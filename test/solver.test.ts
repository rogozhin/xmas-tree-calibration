// Run: node --test -r ts-node/register test/solver.test.ts
//
// A synthetic tree turned in front of a fixed, slightly tilted perspective camera.
// The typed angles are off by up to +-12 degrees, LEDs behind the trunk or inside
// branches are not seen, and a few detections are reflections or wrong codes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { solveTree, project, ViewInput, Vec3, Camera } from '../process/solver';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
function gauss(r: () => number) {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

const FRAME = { width: 1280, height: 720 };

interface Scene {
  tree: Vec3[];
  views: ViewInput[];
  trueAngles: number[];
}

// Tree in real units: 1.8 m high, 0.6 m base radius, camera 2.2 m from the trunk.
function makeScene(seed: number, opts: { views: number; leds: number; reverse?: boolean }): Scene {
  const r = rng(seed);
  const H = 1.8;
  const R = 0.6;
  const D = 2.2;
  const camHeight = 0.8;
  // strip: wound around the tree bottom to top, in and out of the branches
  const tree: Vec3[] = [];
  let phi = 0;
  for (let i = 0; i < opts.leds; i++) {
    const t = i / opts.leds;
    const h = t * H * 0.95 + 0.05;
    const radius = R * (1 - h / H) * (0.55 + 0.45 * r());
    phi += (2 * Math.PI * 14) / opts.leds + gauss(r) * 0.05;
    tree.push({ x: radius * Math.cos(phi), y: h, z: radius * Math.sin(phi) });
  }
  const cam: Camera = {
    f: 950,
    yaw: 1.5 * (Math.PI / 180),
    pitch: -6 * (Math.PI / 180),
    roll: 1.2 * (Math.PI / 180),
    // a real webcam's optical centre is a little off the middle of its 1280x720 frame
    cx: 652,
    cy: 351,
  };
  const views: ViewInput[] = [];
  const trueAngles: number[] = [];
  const step = 360 / opts.views;
  for (let v = 0; v < opts.views; v++) {
    const typed = Math.round(v * step);
    const real = v === 0 ? 0 : typed + (r() * 2 - 1) * 12;
    trueAngles.push(real);
    const th = ((opts.reverse ? -real : real) * Math.PI) / 180;
    const points = tree.map((P) => {
      // into the solver's frame: distance to axis = 1, camera at height 0
      const S = { x: P.x / D, y: (P.y - camHeight) / D, z: P.z / D };
      const q = project(S, th, cam);
      if (!q) return null;
      // hidden behind the trunk/foliage when on the far side, and some random ones
      const depth = -S.x * Math.sin(th) + S.z * Math.cos(th); // + is away from camera
      const radius = Math.hypot(S.x, S.z) || 1e-6;
      if (depth / radius > 0.35) return null;
      if (r() < 0.15) return null;
      if (r() < 0.02) {
        // reflection or wrong code: a spot somewhere else
        return { x: q.x + (r() * 2 - 1) * 80, y: q.y + (r() * 2 - 1) * 80 };
      }
      return { x: q.x + gauss(r) * 0.7, y: q.y + gauss(r) * 0.7 };
    });
    views.push({ angle: typed, points });
  }
  return { tree, views, trueAngles };
}

// Error after the best scale and height shift (the solver cannot know metres).
function alignError(tree: Vec3[], solved: (Vec3 | null)[]) {
  const pairs = tree.map((t, i) => [t, solved[i]] as const).filter(([, s]) => s) as [Vec3, Vec3][];
  const my = pairs.reduce((a, [t]) => a + t.y, 0) / pairs.length;
  const sy = pairs.reduce((a, [, s]) => a + s.y, 0) / pairs.length;
  let num = 0;
  let den = 0;
  for (const [t, s] of pairs) {
    num += t.x * s.x + (t.y - my) * (s.y - sy) + t.z * s.z;
    den += s.x * s.x + (s.y - sy) ** 2 + s.z * s.z;
  }
  const k = num / den;
  const errs = pairs.map(([t, s]) =>
    Math.hypot(t.x - k * s.x, t.y - my - k * (s.y - sy), t.z - k * s.z),
  );
  errs.sort((a, b) => a - b);
  return { median: errs[errs.length >> 1], p90: errs[Math.floor(errs.length * 0.9)], n: pairs.length };
}

for (const seed of [1, 2, 3]) {
  test(`turning tree, 10 rough angles, seed ${seed}`, () => {
    const scene = makeScene(seed, { views: 10, leds: 400 });
    const res = solveTree(scene.views, { leds: 400, frame: FRAME });
    const angleErr = res.views.map((v, k) => Math.abs(v.solved - scene.trueAngles[k]));
    const err = alignError(scene.tree, res.points);
    const multi = res.kind.filter((k) => k === 'multi').length;
    console.log(
      `seed ${seed}: rms ${res.rms.toFixed(2)} px, worst angle error ${Math.max(...angleErr).toFixed(2)} deg, ` +
        `3D error median ${(err.median * 100).toFixed(1)} cm p90 ${(err.p90 * 100).toFixed(1)} cm, ` +
        `${multi} multi-view, ${res.kind.filter((k) => k === 'single').length} single, ` +
        `${res.kind.filter((k) => k === 'none').length} none, dropped ${res.dropped}, f ${res.camera.f.toFixed(0)}`,
    );
    assert.equal(res.mirrored, false);
    assert.ok(Math.max(...angleErr) < 1.5, 'angles found within 1.5 degrees');
    assert.ok(err.median < 0.012, 'median 3D error under 1.2 cm');
    assert.ok(err.p90 < 0.025, '90% of LEDs within 2.5 cm');
    assert.ok(multi > 330);
  });
}

test('tree turned the other way than typed is detected', () => {
  const scene = makeScene(4, { views: 10, leds: 400, reverse: true });
  const res = solveTree(scene.views, { leds: 400, frame: FRAME });
  assert.equal(res.mirrored, true);
  const angleErr = res.views.map((v, k) => Math.abs(v.solved - scene.trueAngles[k]));
  const err = alignError(scene.tree, res.points);
  assert.ok(Math.max(...angleErr) < 1.5, `worst angle error ${Math.max(...angleErr)}`);
  assert.ok(err.median < 0.02, `median 3D error ${err.median}`);
});

test('half a turn only (tree against a wall), 6 views', () => {
  const scene = makeScene(5, { views: 12, leds: 400 });
  // keep only 0..150 degrees
  const views = scene.views.slice(0, 6);
  const res = solveTree(views, { leds: 400, frame: FRAME });
  const angleErr = res.views.map((v, k) => Math.abs(v.solved - scene.trueAngles[k]));
  const err = alignError(scene.tree, res.points);
  console.log(
    `half turn: worst angle error ${Math.max(...angleErr).toFixed(2)} deg, 3D median ${(err.median * 100).toFixed(1)} cm, located ${err.n}`,
  );
  assert.ok(Math.max(...angleErr) < 3);
  assert.ok(err.median < 0.03);
});
