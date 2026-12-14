/* eslint-disable no-continue, no-plusplus, no-console */

// Turns calibration data into a per-LED position table for the firmware (led_positions.h).
//
//   npx ts-node process/positions.ts data.2024.001.ts > ~/Documents/Arduino/xmas-tree/led_positions.h
//
// Same solver as process.ts, but instead of spreading LEDs into an 8x8x16 voxel
// lookup it writes x, y, z and angle per LED, each 0..255:
//   x, y   across the tree, 128 = trunk; (x * MATRIX_SIZE) >> 8 gives the old cell index
//   z      bottom (0) to top (255); (z * MATRIX_HEIGHT) >> 8 gives the old layer index
//   angle  around the trunk, same scale as the old ledAngles table
// Positions outside the grid are clamped to its edge (process.ts put them in cell 8 or
// dropped them). LEDs the camera never located are interpolated along the strip.

import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

interface CalPoint {
  x: number;
  y: number;
  r: number;
}
interface Point {
  x: number;
  y: number;
}
interface Point3D {
  x: number;
  y: number;
  z: number;
}
interface Line {
  slope: number;
  x?: number;
  y0?: number;
}
interface Projections {
  projection1: number;
  projection2: number;
  angle1: number;
  angle2: number;
}
type CalAngleData = Record<string, CalPoint[]>;
type CalData = Record<string, CalAngleData>;
type CalAngleResultData = Record<string, CalPoint>;
type CalResultData = Record<string, CalAngleResultData>;

const leds = process.env.LEDS ? Number(process.env.LEDS) : 500;
const treeRatio = process.env.TREE_RATIO ? Number(process.env.TREE_RATIO) : 2;

const args = process.argv.slice(2);
if (!args[0]) {
  console.error('No data file specified');
  process.exit(1);
}
// eslint-disable-next-line import/no-dynamic-require, @typescript-eslint/no-var-requires
const { dataSet } = require(`./${args[0]}`);
const sizeThreshold = 2;
const onlyMaxSize = true;
const yThreshold = 1.2;

/* solver, unchanged from process.ts */

function preparePoints(data: CalData) {
  const result: CalResultData = {};
  for (const [angle, angleData] of Object.entries(data)) {
    const points: CalAngleData = {};
    for (const [led, ledPoints] of Object.entries(angleData)) {
      if (!ledPoints.length) {
        points[led] = [];
        continue;
      }
      const maxR = Math.max(...ledPoints.map((p) => p.r));
      points[led] = ledPoints.filter((p) =>
        onlyMaxSize ? p.r === maxR : p.r > maxR / sizeThreshold,
      );
    }
    result[angle] = normalizePoints(points);
  }
  return result;
}

function normalizePoints(points: CalAngleData) {
  const allPoints = Object.values(points).reduce((r, p) => [...r, ...p], []);
  const minX = Math.min(...allPoints.map((p) => p.x));
  const maxX = Math.max(...allPoints.map((p) => p.x));
  const minY = Math.min(...allPoints.map((p) => p.y));
  const maxY = Math.max(...allPoints.map((p) => p.y));

  const result: CalAngleResultData = {};
  for (const [led, ledPoints] of Object.entries(points)) {
    if (!ledPoints.length) {
      continue;
    }
    result[led] = {
      x: ((ledPoints[0].x - (minX + maxX) / 2) / (maxX - minX)) * 2,
      y: (1 - (ledPoints[0].y - minY) / (maxY - minY)) * treeRatio * 2,
      r: ledPoints[0].r,
    };
  }
  return result;
}

function getPoints(data: CalResultData) {
  interface Angles {
    a1: number;
    a2: number;
  }
  const result: (Point3D | null)[] = [];
  const angles = Object.keys(data);
  const anglesVar: Angles[] = angles
    .reduce(
      (r, a1) => [...r, ...angles.map((a2) => ({ a1: Number(a1), a2: Number(a2) }))],
      [] as Angles[],
    )
    .filter(({ a1, a2 }) => a1 < a2 && (a2 - a1) % 180 !== 0);
  for (let ledNum = 0; ledNum < leds; ledNum++) {
    const led = angles.map((angle) => data[angle][ledNum]);
    const ys = led.filter((p) => p !== null && p !== undefined).map((p) => p.y);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);

    if (ys.length < 2 || maxY - minY > yThreshold) {
      result[ledNum] = null;
      continue;
    }

    const xs = anglesVar
      .map((as) =>
        data[as.a1][ledNum] && data[as.a2][ledNum]
          ? { ...as, p1: data[as.a1][ledNum].x, p2: data[as.a2][ledNum].x }
          : null,
      )
      .filter(Boolean)
      .map((p) =>
        getAndFilterPointByProjections({
          projection1: p!.p1,
          projection2: p!.p2,
          angle1: Number(p!.a1),
          angle2: Number(p!.a2),
        }),
      )
      .filter(Boolean);

    if (!xs.length) {
      result[ledNum] = null;
      continue;
    }

    result[ledNum] = {
      x: xs.reduce((s, v) => s + v!.x, 0) / xs.length,
      y: xs.reduce((s, v) => s + v!.y, 0) / xs.length,
      z: ys.reduce((s, v) => s + v, 0) / ys.length,
    };
  }
  return result;
}

function cos(angle: number) {
  return Math.cos((angle * Math.PI) / 180);
}
function sin(angle: number) {
  return Math.sin((angle * Math.PI) / 180);
}

function getLineByPoints({ p1, p2 }: { p1: Point; p2: Point }): Line {
  const maxCVNum = 2 ** 31;
  if (p2.x === p1.x || Math.abs(p2.x - p1.x) < 1 / maxCVNum) {
    return { slope: Infinity, x: p1.x };
  }
  const slope = Math.abs(p2.y - p1.y) > 1 / maxCVNum ? (p2.y - p1.y) / (p2.x - p1.x) : 0;
  return { slope, y0: p1.y - p1.x * slope };
}
function getLinesIntersect({ line1, line2 }: { line1: Line; line2: Line }) {
  if (line1.slope !== line2.slope) {
    if (line1.slope === Infinity || line2.slope === Infinity) {
      if (line1.slope === Infinity) {
        return { x: line1.x, y: line2.slope * line1.x! + line2.y0! };
      }
      return { x: line2.x, y: line1.slope * line2.x! + line1.y0! };
    }
    const x = (line2.y0! - line1.y0!) / (line1.slope - line2.slope);
    return { x, y: line1.slope * x + line1.y0! };
  }
  return { x: undefined, y: undefined };
}

function getAndFilterPointByProjections(params: Projections) {
  const result = getPointByProjections(params);
  const t = 1.5;
  if (
    result.x === undefined ||
    result.y === undefined ||
    result.x < -t ||
    result.x > t ||
    result.y < -t ||
    result.y > t
  ) {
    return null;
  }
  return { x: result.x, y: result.y };
}
function getPointByProjections({ projection1, projection2, angle1, angle2 }: Projections) {
  const isRight = (angle2 - angle1) % 90 === 0;
  const p11 = { x: projection1 * cos(angle1), y: projection1 * sin(angle1) };
  const p21 = { x: projection2 * cos(angle2), y: projection2 * sin(angle2) };

  let p12;
  let p22;
  if (isRight) {
    p12 = { x: projection1 * cos(angle1), y: projection2 * sin(angle2) };
    p22 = p12;
  } else {
    const l12 = projection1 / cos(angle2 - angle1);
    const l22 = projection2 / cos(angle2 - angle1);
    p12 = { x: l12 * cos(angle2), y: l12 * sin(angle2) };
    p22 = { x: l22 * cos(angle1), y: l22 * sin(angle1) };
  }

  const line1 = getLineByPoints({ p1: p11, p2: p12 });
  const line2 = getLineByPoints({ p1: p21, p2: p22 });
  return getLinesIntersect({ line1, line2 });
}

/* per-LED table */

// LEDs the solver could not place get positions interpolated between their nearest
// placed neighbours on the strip (or copied from the nearest one at the strip ends).
export function fillGaps(points: (Point3D | null)[]): { filled: Point3D[]; interpolated: boolean[] } {
  const known = points.map((p, i) => (p ? i : -1)).filter((i) => i >= 0);
  if (!known.length) {
    throw new Error('No LED was located: nothing to interpolate from');
  }
  const filled: Point3D[] = [];
  const interpolated: boolean[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p) {
      filled.push(p);
      interpolated.push(false);
      continue;
    }
    const prev = [...known].reverse().find((k) => k < i);
    const next = known.find((k) => k > i);
    let q: Point3D;
    if (prev === undefined) {
      q = points[next!]!;
    } else if (next === undefined) {
      q = points[prev]!;
    } else {
      const a = points[prev]!;
      const b = points[next]!;
      const t = (i - prev) / (next - prev);
      q = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
    }
    filled.push({ ...q });
    interpolated.push(true);
  }
  return { filled, interpolated };
}

function toByte(v: number) {
  return Math.min(255, Math.max(0, Math.floor(v)));
}

// x, y: solver range -1..1 maps to 0..255; z: 0..treeRatio*2 maps to 0..255.
// Chosen so (x * 8) >> 8 and (z * 16) >> 8 give exactly the cells process.ts used.
export function toLedPos(p: Point3D) {
  const x = toByte(((p.x + 1) / 2) * 256);
  const y = toByte(((p.y + 1) / 2) * 256);
  const z = toByte((p.z / (treeRatio * 2)) * 256);
  // same formula as angles.ts, applied to the LED itself instead of its cell center
  const deg = (180 * -Math.atan2(p.y, p.x)) / Math.PI + 90;
  const angle = Math.round(((deg + 180) / 360) * 255) % 256;
  return { x, y, z, angle };
}

function printHeader(points: Point3D[], interpolated: boolean[]) {
  const interpolatedCount = interpolated.filter(Boolean).length;
  const lines: string[] = [];
  lines.push('#ifndef NYT_LED_POSITIONS_h');
  lines.push('#define NYT_LED_POSITIONS_h');
  lines.push('');
  lines.push(`// Generated by xmas-tree-calibration/process/positions.ts from ${args[0]}`);
  lines.push('// x, y: 0..255 across the tree (128 = trunk), z: 0..255 bottom to top,');
  lines.push('// angle: 0..255 around the trunk. Do not edit by hand: regenerate instead.');
  lines.push(
    `// ${points.length - interpolatedCount} LEDs located by calibration, ${interpolatedCount} interpolated along the strip (marked *).`,
  );
  lines.push('');
  lines.push('#include <stdint.h>');
  lines.push('');
  lines.push('struct LedPos {');
  lines.push('  uint8_t x, y, z, angle;');
  lines.push('};');
  lines.push('');
  lines.push(`#define LED_POSITIONS_COUNT ${points.length}`);
  lines.push('');
  lines.push('static const LedPos ledPositions[LED_POSITIONS_COUNT] = {');
  points.forEach((p, i) => {
    const { x, y, z, angle } = toLedPos(p);
    lines.push(`  {${x}, ${y}, ${z}, ${angle}}, // ${i}${interpolated[i] ? ' *' : ''}`);
  });
  lines.push('};');
  lines.push('');
  lines.push('#endif');
  console.log(lines.join('\n'));
}

export function solve() {
  return getPoints(preparePoints(dataSet));
}

if (require.main === module) {
  const { filled, interpolated } = fillGaps(solve());
  printHeader(filled, interpolated);
}

/* eslint-enable no-continue, no-plusplus, no-console */
