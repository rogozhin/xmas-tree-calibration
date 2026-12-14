/* eslint-disable no-plusplus, no-continue */

// 3D solver for a tree turned in front of a fixed camera.
//
// Model: a pinhole camera that never moves; the tree turns about a vertical axis
// between captures. The solver finds, together:
//   - each LED's 3D position,
//   - how far the tree was turned for each capture (the typed angle is only a guess),
//   - the camera's focal length and its small tilts (yaw, pitch, roll).
// It does this by bundle adjustment: it moves everything until each LED, projected
// into every view it was seen in, lands where the camera saw it.
//
// Frame: X right and Z away from the camera at angle 0, Y up, the turning axis is the
// Y axis. The camera sits at (0, 0, -1): distance to the axis is the unit of length and
// the camera height is Y = 0. Turning the tree by angle a maps (X, Z) to
// (X cos a + Z sin a, -X sin a + Z cos a), the same convention as process.ts.
//
// Robustness:
//   - residuals use a Cauchy weight, so a reflection or a wrong code in one view barely
//     pulls the LED; such observations are dropped after the first pass;
//   - a weak "strip" prior keeps each LED near the midpoint of its strip neighbours.
//     It hardly moves LEDs seen in two or more views, and gives depth to LEDs seen
//     in only one.

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}
export interface Obs {
  x: number;
  y: number;
}
export interface ViewInput {
  angle: number; // degrees, the typed guess
  points: (Obs | null)[]; // per LED, image pixels (y down)
}
export interface SolveOptions {
  leds: number;
  stripWeight?: number; // strength of the strip prior, default 0.1
  cauchy?: number; // px, residual scale of the robust weight, default 3
  // Camera frame size. A webcam's optical centre sits near the frame's middle; knowing
  // it removes a near-ambiguity that otherwise stretches heights by about 1%.
  frame?: { width: number; height: number };
  iterations?: number; // joint refinement rounds per pass, default 25
  log?: (msg: string) => void;
}
export type LedKind = 'multi' | 'single' | 'none';
export interface SolveResult {
  points: (Vec3 | null)[];
  kind: LedKind[];
  ledError: (number | null)[]; // rms reprojection error per LED, px
  views: { typed: number; solved: number; rms: number; used: number }[];
  camera: Camera;
  rms: number;
  dropped: number; // observations rejected as outliers
  mirrored: boolean; // true if the tree was turned the other way round than typed
}
export interface Camera {
  f: number;
  yaw: number;
  pitch: number;
  roll: number;
  cx: number;
  cy: number;
}

const DEG = Math.PI / 180;

interface Opts {
  leds: number;
  stripWeight: number;
  cauchy: number;
  iterations: number;
  frame?: { width: number; height: number };
}

interface Ob {
  led: number;
  view: number;
  x: number;
  y: number;
  w: number; // robust weight
  on: boolean;
}

interface State {
  centre: { x: number; y: number; sigma: number } | null; // soft hint for (cx, cy)
  cam: Camera;
  theta: number[]; // radians, per view; theta[0] is fixed
  P: (Vec3 | null)[];
}

export function project(P: Vec3, theta: number, cam: Camera): Obs | null {
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  // tree turned
  const qx = P.x * c + P.z * s;
  const qy = P.y;
  const qz = -P.x * s + P.z * c + 1; // relative to the camera at z = -1
  // camera tilt: Ry(yaw), then Rx(pitch), then Rz(roll)
  const cy = Math.cos(cam.yaw);
  const sy = Math.sin(cam.yaw);
  const x1 = qx * cy + qz * sy;
  const z1 = -qx * sy + qz * cy;
  const cp = Math.cos(cam.pitch);
  const sp = Math.sin(cam.pitch);
  const y2 = qy * cp - z1 * sp;
  const z2 = qy * sp + z1 * cp;
  const cr = Math.cos(cam.roll);
  const sr = Math.sin(cam.roll);
  const x3 = x1 * cr - y2 * sr;
  const y3 = x1 * sr + y2 * cr;
  if (z2 < 0.05) {
    return null; // behind (or at) the camera
  }
  return { x: cam.cx + (cam.f * x3) / z2, y: cam.cy - (cam.f * y3) / z2 };
}

// Solves the small linear system A x = b (A symmetric, n <= ~20) by Gaussian elimination.
function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let k = 0; k < n; k++) {
    let p = k;
    for (let i = k + 1; i < n; i++) {
      if (Math.abs(M[i][k]) > Math.abs(M[p][k])) p = i;
    }
    if (Math.abs(M[p][k]) < 1e-12) return null;
    [M[k], M[p]] = [M[p], M[k]];
    for (let i = k + 1; i < n; i++) {
      const m = M[i][k] / M[k][k];
      for (let j = k; j <= n; j++) M[i][j] -= m * M[k][j];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let j = i + 1; j < n; j++) s -= M[i][j] * x[j];
    x[i] = s / M[i][i];
  }
  return x;
}

// Generic Levenberg-Marquardt on a residual function with a numeric Jacobian.
function levenberg(
  params: number[],
  residuals: (p: number[]) => number[],
  steps: number[],
  iterations: number,
): number[] {
  let p = [...params];
  let r = residuals(p);
  let cost = r.reduce((s, v) => s + v * v, 0);
  let lambda = 1e-3;
  for (let it = 0; it < iterations; it++) {
    const n = p.length;
    const J: number[][] = [];
    for (let k = 0; k < n; k++) {
      const pp = [...p];
      const pm = [...p];
      pp[k] += steps[k];
      pm[k] -= steps[k];
      const rp = residuals(pp);
      const rm = residuals(pm);
      J.push(rp.map((v, i) => (v - rm[i]) / (2 * steps[k])));
    }
    const JtJ = Array.from({ length: n }, (_, a) =>
      Array.from({ length: n }, (__, b) => {
        let s = 0;
        for (let i = 0; i < r.length; i++) s += J[a][i] * J[b][i];
        return s;
      }),
    );
    const Jtr = Array.from({ length: n }, (_, a) => {
      let s = 0;
      for (let i = 0; i < r.length; i++) s += J[a][i] * r[i];
      return -s;
    });
    let improved = false;
    for (let tries = 0; tries < 8; tries++) {
      const A = JtJ.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-9 : v)));
      const d = solveLinear(A, Jtr);
      if (!d) {
        lambda *= 10;
        continue;
      }
      const q = p.map((v, k) => v + d[k]);
      const rq = residuals(q);
      const cq = rq.reduce((s, v) => s + v * v, 0);
      if (Number.isFinite(cq) && cq < cost) {
        p = q;
        r = rq;
        cost = cq;
        lambda = Math.max(lambda / 10, 1e-7);
        improved = true;
        break;
      }
      lambda *= 10;
    }
    if (!improved) break;
  }
  return p;
}

const BEHIND = 1e4; // residual for a projection behind the camera

function obsResidual(o: Ob, P: Vec3, s: State, out: number[]) {
  const q = project(P, s.theta[o.view], s.cam);
  const w = Math.sqrt(o.w);
  if (!q) {
    out.push(BEHIND * w, BEHIND * w);
  } else {
    out.push((q.x - o.x) * w, (q.y - o.y) * w);
  }
}

function stripMid(s: State, i: number): Vec3 | null {
  const a = s.P[i - 1];
  const b = s.P[i + 1];
  if (a && b) return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 };
  return null;
}

function solvePoints(s: State, byLed: Ob[][], opt: Opts) {
  const h = 1e-4;
  for (let i = 0; i < byLed.length; i++) {
    const obs = byLed[i].filter((o) => o.on);
    if (!obs.length || !s.P[i]) continue;
    const mid = stripMid(s, i);
    const weight = opt.stripWeight * s.cam.f;
    const res = (p: number[]) => {
      const P = { x: p[0], y: p[1], z: p[2] };
      const out: number[] = [];
      for (const o of obs) obsResidual(o, P, s, out);
      if (mid) {
        out.push((P.x - mid.x) * weight, (P.y - mid.y) * weight, (P.z - mid.z) * weight);
      } else {
        // no neighbours to lean on: a very weak pull to the axis keeps depth finite
        out.push(P.x * weight * 0.05, P.z * weight * 0.05);
      }
      return out;
    };
    const p = levenberg([s.P[i]!.x, s.P[i]!.y, s.P[i]!.z], res, [h, h, h], 6);
    s.P[i] = { x: p[0], y: p[1], z: p[2] };
  }
}

// Camera parameters: [log f, yaw, pitch, roll, cx, cy, theta_1 .. theta_n-1].
// The optical centre (cx, cy) is nearly interchangeable with small yaw/pitch, but not
// quite: fixing it in the wrong place bends heights by about a centimetre.
const CAM = 6;
function packCamera(s: State) {
  return [Math.log(s.cam.f), s.cam.yaw, s.cam.pitch, s.cam.roll, s.cam.cx, s.cam.cy, ...s.theta.slice(1)];
}
function unpackCamera(s: State, p: number[]): State {
  return {
    cam: { f: Math.exp(p[0]), yaw: p[1], pitch: p[2], roll: p[3], cx: p[4], cy: p[5] },
    theta: [s.theta[0], ...p.slice(CAM)],
    centre: s.centre,
    P: s.P,
  };
}

function solveCamera(s: State, all: Ob[]) {
  const obs = all.filter((o) => o.on && s.P[o.led]);
  const res = (p: number[]) => {
    const t = unpackCamera(s, p);
    const out: number[] = [];
    for (const o of obs) obsResidual(o, t.P[o.led]!, t, out);
    if (t.centre) {
      out.push((t.cam.cx - t.centre.x) / t.centre.sigma, (t.cam.cy - t.centre.y) / t.centre.sigma);
    }
    return out;
  };
  const p0 = packCamera(s);
  const p = levenberg(p0, res, p0.map((v, k) => (k === 4 || k === 5 ? 1e-3 : 1e-5)), 4);
  const t = unpackCamera(s, p);
  s.cam = t.cam;
  s.theta = t.theta;
}

// One joint Levenberg-Marquardt step over the camera and every LED at once, using the
// Schur complement: each LED only touches its own 3 unknowns plus the shared camera
// unknowns, so the big system reduces to a small one for the camera.
// The strip prior uses the neighbours' positions from the start of the step.
function priorWeight(s: State, opt: { stripWeight: number }) {
  return opt.stripWeight * s.cam.f;
}

function totalCost(s: State, byLed: Ob[][], mids: (Vec3 | null)[], pw: number) {
  let cost = 0;
  if (s.centre) {
    cost += ((s.cam.cx - s.centre.x) ** 2 + (s.cam.cy - s.centre.y) ** 2) / s.centre.sigma ** 2;
  }
  for (let i = 0; i < byLed.length; i++) {
    const P = s.P[i];
    if (!P) continue;
    let any = false;
    for (const o of byLed[i]) {
      if (!o.on) continue;
      any = true;
      const q = project(P, s.theta[o.view], s.cam);
      cost += q ? o.w * ((q.x - o.x) ** 2 + (q.y - o.y) ** 2) : o.w * 2 * BEHIND * BEHIND;
    }
    if (!any) continue;
    const m = mids[i];
    if (m) cost += pw * pw * ((P.x - m.x) ** 2 + (P.y - m.y) ** 2 + (P.z - m.z) ** 2);
    else cost += (pw * 0.05) ** 2 * (P.x * P.x + P.z * P.z);
  }
  return cost;
}

function inv3(m: number[][]): number[][] | null {
  const [[a, b, c], [d, e, f], [g, h, k]] = m;
  const A = e * k - f * h;
  const B = -(d * k - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-18) return null;
  return [
    [A / det, -(b * k - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * k - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

function jointSolve(s: State, byLed: Ob[][], opt: { stripWeight: number }, iterations: number) {
  let lambda = 1e-3;
  for (let it = 0; it < iterations; it++) {
    const mids = s.P.map((_, i) => stripMid(s, i));
    const pw = priorWeight(s, opt);
    const nc = CAM + s.theta.length - 1;
    const c0 = packCamera(s);
    const U = Array.from({ length: nc }, () => new Array(nc).fill(0));
    const gc = new Array(nc).fill(0);
    const blocks: { i: number; V: number[][]; g: number[]; W: number[][] }[] = [];
    const hp = 1e-6;
    const hc = 1e-6;
    for (let i = 0; i < byLed.length; i++) {
      const P = s.P[i];
      const obs = byLed[i].filter((o) => o.on);
      if (!P || !obs.length) continue;
      const V = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ];
      const g = [0, 0, 0];
      const W = Array.from({ length: nc }, () => [0, 0, 0]);
      const pv = [P.x, P.y, P.z];
      for (const o of obs) {
        const q = project(P, s.theta[o.view], s.cam);
        if (!q) continue;
        const sw = Math.sqrt(o.w);
        const r = [(q.x - o.x) * sw, (q.y - o.y) * sw];
        // d r / d point
        const Jp: number[][] = [];
        for (let k = 0; k < 3; k++) {
          const a = [...pv];
          const b = [...pv];
          a[k] += hp;
          b[k] -= hp;
          const qa = project({ x: a[0], y: a[1], z: a[2] }, s.theta[o.view], s.cam);
          const qb = project({ x: b[0], y: b[1], z: b[2] }, s.theta[o.view], s.cam);
          Jp.push(qa && qb ? [((qa.x - qb.x) / (2 * hp)) * sw, ((qa.y - qb.y) / (2 * hp)) * sw] : [0, 0]);
        }
        // d r / d camera: the 4 shared unknowns and this view's angle
        const idx = [0, 1, 2, 3, 4, 5];
        if (o.view > 0) idx.push(CAM - 1 + o.view);
        const Jc: { k: number; d: number[] }[] = [];
        for (const k of idx) {
          const a = [...c0];
          const b = [...c0];
          a[k] += hc;
          b[k] -= hc;
          const sa = unpackCamera(s, a);
          const sb = unpackCamera(s, b);
          const qa = project(P, sa.theta[o.view], sa.cam);
          const qb = project(P, sb.theta[o.view], sb.cam);
          Jc.push({ k, d: qa && qb ? [((qa.x - qb.x) / (2 * hc)) * sw, ((qa.y - qb.y) / (2 * hc)) * sw] : [0, 0] });
        }
        for (let a = 0; a < 3; a++) {
          g[a] += Jp[a][0] * r[0] + Jp[a][1] * r[1];
          for (let b = 0; b < 3; b++) V[a][b] += Jp[a][0] * Jp[b][0] + Jp[a][1] * Jp[b][1];
        }
        for (const ca of Jc) {
          gc[ca.k] += ca.d[0] * r[0] + ca.d[1] * r[1];
          for (const cb of Jc) U[ca.k][cb.k] += ca.d[0] * cb.d[0] + ca.d[1] * cb.d[1];
          for (let b = 0; b < 3; b++) W[ca.k][b] += ca.d[0] * Jp[b][0] + ca.d[1] * Jp[b][1];
        }
      }
      const m = mids[i];
      if (m) {
        const w2 = pw * pw;
        g[0] += w2 * (P.x - m.x);
        g[1] += w2 * (P.y - m.y);
        g[2] += w2 * (P.z - m.z);
        for (let a = 0; a < 3; a++) V[a][a] += w2;
      } else {
        const w2 = (pw * 0.05) ** 2;
        g[0] += w2 * P.x;
        g[2] += w2 * P.z;
        V[0][0] += w2;
        V[2][2] += w2;
      }
      blocks.push({ i, V, g, W });
    }

    if (s.centre) {
      const w2 = 1 / s.centre.sigma ** 2;
      U[4][4] += w2;
      U[5][5] += w2;
      gc[4] += w2 * (s.cam.cx - s.centre.x);
      gc[5] += w2 * (s.cam.cy - s.centre.y);
    }
    const cost0 = totalCost(s, byLed, mids, pw);
    let accepted = false;
    for (let tries = 0; tries < 8 && !accepted; tries++) {
      const S = U.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-9 : v)));
      const rhs = gc.map((v) => -v);
      const Vinv: (number[][] | null)[] = [];
      for (const bl of blocks) {
        const Vd = bl.V.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-12 : v)));
        const vi = inv3(Vd);
        Vinv.push(vi);
        if (!vi) continue;
        // Y = W V^-1  (nc x 3)
        const Y = bl.W.map((w) => [0, 1, 2].map((b) => w[0] * vi[0][b] + w[1] * vi[1][b] + w[2] * vi[2][b]));
        for (let a = 0; a < nc; a++) {
          for (let b = 0; b < nc; b++) {
            S[a][b] -= Y[a][0] * bl.W[b][0] + Y[a][1] * bl.W[b][1] + Y[a][2] * bl.W[b][2];
          }
          rhs[a] += Y[a][0] * bl.g[0] + Y[a][1] * bl.g[1] + Y[a][2] * bl.g[2];
        }
      }
      const dc = solveLinear(S, rhs);
      if (!dc) {
        lambda *= 10;
        continue;
      }
      const trial: State = { ...unpackCamera(s, c0.map((v, k) => v + dc[k])), P: [...s.P] };
      blocks.forEach((bl, n) => {
        const vi = Vinv[n];
        if (!vi) return;
        const b = [0, 1, 2].map(
          (a) => -bl.g[a] - (bl.W.reduce((acc, w, k) => acc + w[a] * dc[k], 0)),
        );
        const d = [0, 1, 2].map((a) => vi[a][0] * b[0] + vi[a][1] * b[1] + vi[a][2] * b[2]);
        const P = s.P[bl.i]!;
        trial.P[bl.i] = { x: P.x + d[0], y: P.y + d[1], z: P.z + d[2] };
      });
      const cost1 = totalCost(trial, byLed, mids, priorWeight(trial, opt));
      if (Number.isFinite(cost1) && cost1 < cost0) {
        s.cam = trial.cam;
        s.theta = trial.theta;
        s.P = trial.P;
        lambda = Math.max(lambda / 10, 1e-7);
        accepted = true;
      } else {
        lambda *= 10;
      }
    }
    if (!accepted) break;
  }
}

function residualOf(o: Ob, s: State): number {
  const P = s.P[o.led];
  if (!P) return Infinity;
  const q = project(P, s.theta[o.view], s.cam);
  return q ? Math.hypot(q.x - o.x, q.y - o.y) : Infinity;
}

function reweight(s: State, all: Ob[], c: number) {
  for (const o of all) {
    const r = residualOf(o, s);
    o.w = Number.isFinite(r) ? 1 / (1 + (r / c) ** 2) : 0;
  }
}

function robustCost(s: State, all: Ob[], c: number) {
  let cost = 0;
  for (const o of all) {
    if (!o.on) continue;
    const r = residualOf(o, s);
    cost += Number.isFinite(r) ? Math.log(1 + (r / c) ** 2) : 50;
  }
  return cost;
}

function median(v: number[]) {
  if (!v.length) return 0;
  const a = [...v].sort((x, y) => x - y);
  return a[a.length >> 1];
}

// Starting positions: each LED on the ray of its first view, at the axis's depth.
function initPoints(s: State, byLed: Ob[][]) {
  for (let i = 0; i < byLed.length; i++) {
    const o = byLed[i].find((b) => b.on);
    if (!o) {
      s.P[i] = null;
      continue;
    }
    // ignoring tilt: at depth 1 the image offset maps straight to X / Y
    const u = (o.x - s.cam.cx) / s.cam.f;
    const v = -(o.y - s.cam.cy) / s.cam.f;
    const t = s.theta[o.view];
    // the point (u, v, 0) in the turned frame, turned back into the tree frame
    s.P[i] = { x: u * Math.cos(t), y: v, z: u * Math.sin(t) };
  }
}

function runOnce(
  views: ViewInput[],
  all: Ob[],
  byLed: Ob[][],
  f0: number,
  sign: number,
  opt: Opts,
): State {
  const { frame } = opt;
  const xs = all.map((o) => o.x);
  const ys = all.map((o) => o.y);
  const s: State = {
    centre: frame
      ? { x: frame.width / 2, y: frame.height / 2, sigma: 0.02 * Math.max(frame.width, frame.height) }
      : null,
    cam: {
      f: f0,
      yaw: 0,
      pitch: 0,
      roll: 0,
      cx: frame ? frame.width / 2 : (Math.min(...xs) + Math.max(...xs)) / 2,
      cy: frame ? frame.height / 2 : (Math.min(...ys) + Math.max(...ys)) / 2,
    },
    theta: views.map((v) => sign * (v.angle - views[0].angle) * DEG),
    P: new Array(byLed.length).fill(null),
  };
  for (const o of all) {
    o.w = 1;
    o.on = true;
  }
  initPoints(s, byLed);
  // a few cheap alternating rounds to get near, then joint steps
  for (let it = 0; it < 4; it++) {
    solvePoints(s, byLed, opt);
    solveCamera(s, all);
    reweight(s, all, opt.cauchy);
  }
  for (let it = 0; it < opt.iterations; it++) {
    jointSolve(s, byLed, opt, 2);
    reweight(s, all, opt.cauchy);
  }
  return s;
}

export function solveTree(views: ViewInput[], options: SolveOptions): SolveResult {
  const opt: Opts = {
    stripWeight: 0.1,
    cauchy: 3,
    iterations: 25,
    ...options,
  };
  const log = options.log ?? (() => undefined);
  const sorted = [...views].sort((a, b) => a.angle - b.angle);
  const all: Ob[] = [];
  const byLed: Ob[][] = Array.from({ length: opt.leds }, () => []);
  sorted.forEach((v, view) => {
    v.points.forEach((p, led) => {
      if (!p || led >= opt.leds) return;
      const o = { led, view, x: p.x, y: p.y, w: 1, on: true };
      all.push(o);
      byLed[led].push(o);
    });
  });
  if (!all.length) throw new Error('No LED was seen in any view');

  // Unknowns that a local solver may not find on its own: the focal length (how
  // strong the perspective is) and which way the tree was turned. Try a few starts,
  // keep the best.
  const ys = all.map((o) => o.y);
  const heightPx = Math.max(...ys) - Math.min(...ys);
  const quick = { ...opt, iterations: Math.max(5, Math.round(opt.iterations / 3)) };
  type Start = { cost: number; sign: number; fov: number };
  const bestOf: Record<number, Start> = {};
  for (const sign of [1, -1]) {
    for (const fov of [15, 30, 45, 60]) {
      // fov: how many degrees the tree's height spans in the picture
      const f0 = heightPx / (2 * Math.tan((fov / 2) * DEG));
      const s = runOnce(sorted, all, byLed, f0, sign, quick);
      const cost = robustCost(s, all, opt.cauchy);
      log(`  start ${sign > 0 ? 'as typed' : 'mirrored'}, tree spans ${fov} deg: cost ${cost.toFixed(1)}`);
      if (!bestOf[sign] || cost < bestOf[sign].cost) bestOf[sign] = { cost, sign, fov };
    }
  }
  // With a distant camera (weak perspective) a mirrored tree turned the other way fits
  // almost as well, so the typed direction wins unless the other is clearly better.
  const best = bestOf[-1].cost < bestOf[1].cost * 0.85 ? bestOf[-1] : bestOf[1];
  const f0 = heightPx / (2 * Math.tan((best.fov / 2) * DEG));
  const s = runOnce(sorted, all, byLed, f0, best.sign, opt);

  // Drop observations that disagree with the rest, then polish.
  const res = all.map((o) => residualOf(o, s));
  const limit = Math.max(8, 5 * median(res.filter(Number.isFinite)));
  let dropped = 0;
  all.forEach((o, k) => {
    if (!(res[k] <= limit)) {
      o.on = false;
      dropped++;
    }
  });
  log(`  dropped ${dropped} observations further than ${limit.toFixed(1)} px from the fit`);
  for (let it = 0; it < Math.round(opt.iterations / 2); it++) {
    jointSolve(s, byLed, opt, 2);
    reweight(s, all, opt.cauchy);
  }

  // Results per LED
  const kind: LedKind[] = [];
  const ledError: (number | null)[] = [];
  const points: (Vec3 | null)[] = [];
  for (let i = 0; i < opt.leds; i++) {
    const on = byLed[i].filter((o) => o.on);
    const nViews = new Set(on.map((o) => o.view)).size;
    if (!nViews || !s.P[i]) {
      kind.push('none');
      ledError.push(null);
      points.push(null);
      continue;
    }
    kind.push(nViews >= 2 ? 'multi' : 'single');
    const r = on.map((o) => residualOf(o, s));
    ledError.push(Math.sqrt(r.reduce((a, v) => a + v * v, 0) / r.length));
    points.push(s.P[i]);
  }
  // A single-view LED gets its depth only from its strip neighbours; if those were
  // missing too, it has no real depth: leave it to interpolation.
  for (let i = 0; i < opt.leds; i++) {
    if (kind[i] === 'single' && !(points[i - 1] && points[i + 1])) {
      kind[i] = 'none';
      points[i] = null;
      ledError[i] = null;
    }
  }

  const used = all.filter((o) => o.on);
  const viewsOut = sorted.map((v, k) => {
    const r = used.filter((o) => o.view === k).map((o) => residualOf(o, s));
    return {
      typed: v.angle,
      solved: sorted[0].angle + (best.sign * s.theta[k]) / DEG,
      rms: Math.sqrt(r.reduce((a, x) => a + x * x, 0) / Math.max(1, r.length)),
      used: r.length,
    };
  });
  const rAll = used.map((o) => residualOf(o, s));
  return {
    points,
    kind,
    ledError,
    views: viewsOut,
    camera: s.cam,
    rms: Math.sqrt(rAll.reduce((a, x) => a + x * x, 0) / Math.max(1, rAll.length)),
    dropped,
    mirrored: best.sign < 0,
  };
}

/* eslint-enable no-plusplus, no-continue */
