/* eslint-disable no-console, no-plusplus */
// Synthetic check of static/js/binary-decoder.js: renders a cone-shaped tree of LEDs
// as a camera would see it (blur, overlapping blobs, saturation, ambient light, a lamp,
// noise, global flicker), runs the binary-pattern frames through the decoder and
// compares with the true positions.
//
//   node --test test/

const test = require('node:test');
const assert = require('node:assert');
const BinaryDecoder = require('../static/js/binary-decoder.js');

const { PARITY_BIT, parity } = BinaryDecoder;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
function gauss(rand) {
  return Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
}

function makeTree({ leds, width, height, seed }) {
  const rand = rng(seed);
  const top = height * 0.05;
  const treeH = height * 0.9;
  const maxR = width * 0.4;
  const out = [];
  for (let i = 0; i < leds; i++) {
    // the strip spirals up the tree, like a real string of lights
    const z = i / leds + (rand() - 0.5) * 0.02;
    const theta = i * 0.35 + rand() * 0.3;
    const r = (1 - z) * maxR * (0.6 + 0.4 * rand());
    const depth = Math.sin(theta); // < 0: behind the trunk
    out.push({
      x: width / 2 + r * Math.cos(theta),
      y: top + (1 - z) * treeH,
      visible: depth > -0.4 && rand() > 0.1, // back side and branches hide some
      amp: 140 + rand() * 300, // bright LEDs saturate the sensor
      sigma: 1.2 + rand() * 1.8,
    });
  }
  return out;
}

function render({ tree, width, height, isOn, rand, glow = 0 }) {
  const img = new Float32Array(width * height);
  const flicker = gauss(rand) * 3;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let v = 25 + (35 * y) / height + flicker;
      const lx = x - width * 0.9;
      const ly = y - height * 0.1;
      v += 230 * Math.exp(-(lx * lx + ly * ly) / (2 * 15 * 15)); // a room lamp
      img[y * width + x] = v;
    }
  }
  tree.forEach((led, i) => {
    if (!isOn(i)) {
      return;
    }
    if (glow) {
      // every LED, hidden ones too, lights the branches around it
      const s = 18;
      for (let y = Math.max(0, Math.floor(led.y) - 54); y <= Math.min(height - 1, led.y + 54); y++) {
        for (let x = Math.max(0, Math.floor(led.x) - 54); x <= Math.min(width - 1, led.x + 54); x++) {
          const d2 = (x - led.x) ** 2 + (y - led.y) ** 2;
          img[y * width + x] += glow * Math.exp(-d2 / (2 * s * s));
        }
      }
    }
    if (!led.visible) {
      return;
    }
    const reach = Math.ceil(led.sigma * 4);
    for (let y = Math.max(0, Math.floor(led.y) - reach); y <= Math.min(height - 1, led.y + reach); y++) {
      for (let x = Math.max(0, Math.floor(led.x) - reach); x <= Math.min(width - 1, led.x + reach); x++) {
        const dx = x - led.x;
        const dy = y - led.y;
        img[y * width + x] += led.amp * Math.exp(-(dx * dx + dy * dy) / (2 * led.sigma * led.sigma));
      }
    }
  });
  const out = new Uint8ClampedArray(width * height);
  for (let p = 0; p < img.length; p++) {
    out[p] = img[p] + gauss(rand) * 4;
  }
  return out;
}

function bitOf(i, bit) {
  return bit === PARITY_BIT ? parity(i) : (i >> bit) & 1;
}

function runCalibration({ leds, seed, glow, ...options }) {
  const width = 500;
  const height = 700;
  const tree = makeTree({ leds, width, height, seed });
  const rand = rng(seed + 1);
  const decoder = new BinaryDecoder({ width, height, leds, ...options });
  const strong = [];
  for (const bit of decoder.bits) {
    const pattern = render({ tree, width, height, rand, glow, isOn: (i) => bitOf(i, bit) === 1 });
    const inverse = render({ tree, width, height, rand, glow, isOn: (i) => bitOf(i, bit) === 0 });
    strong.push(decoder.addPair(bit, pattern, inverse));
  }
  const points = decoder.finish();

  // LEDs whose blobs overlap another visible LED on camera pull each other a little;
  // only LEDs with no neighbour within 6 px count as misplaced when they are off.
  const nearest = (led) =>
    Math.min(
      ...tree.filter((o) => o !== led && o.visible).map((o) => Math.hypot(o.x - led.x, o.y - led.y)),
    );
  const errors = [];
  let wrong = 0;
  let overlapped = 0;
  let ghosts = 0;
  tree.forEach((led, i) => {
    const p = points[i];
    if (!p) {
      return;
    }
    if (!led.visible) {
      ghosts++;
      return;
    }
    const e = Math.hypot(p.x - led.x, p.y - led.y);
    errors.push(e);
    if (e > 1.5) {
      if (nearest(led) > 6) {
        wrong++;
      } else {
        overlapped++;
      }
    }
  });
  errors.sort((a, b) => a - b);
  const visible = tree.filter((l) => l.visible).length;
  return {
    frames: decoder.bits.length * 2,
    visible,
    found: errors.length,
    wrong,
    overlapped,
    ghosts,
    medianErrorPx: errors[errors.length >> 1],
    p95ErrorPx: errors[Math.floor(errors.length * 0.95)],
    strong,
  };
}

test('decodes a 400-LED tree from 20 frames', () => {
  const r = runCalibration({ leds: 400, seed: 7 });
  console.log(r);
  assert.strictEqual(r.frames, 20);
  assert.ok(r.found / r.visible > 0.9, `found only ${r.found} of ${r.visible} visible LEDs`);
  assert.strictEqual(r.wrong, 0, `${r.wrong} isolated LEDs misplaced`);
  assert.strictEqual(r.ghosts, 0, `${r.ghosts} hidden LEDs reported`);
  assert.ok(r.medianErrorPx < 0.5, `median error ${r.medianErrorPx}px`);
});

test('stays accurate on other layouts', () => {
  for (const seed of [1, 2, 3]) {
    const r = runCalibration({ leds: 400, seed });
    assert.ok(r.found / r.visible > 0.9, `seed ${seed}: found ${r.found} of ${r.visible}`);
    assert.strictEqual(r.wrong, 0, `seed ${seed}: ${r.wrong} isolated LEDs misplaced`);
    assert.strictEqual(r.ghosts, 0, `seed ${seed}: ${r.ghosts} hidden LEDs reported`);
  }
});

test('glow on the branches does not turn into LEDs', () => {
  for (const seed of [1, 7]) {
    const r = runCalibration({ leds: 400, seed, glow: 10 });
    assert.ok(r.found / r.visible > 0.85, `seed ${seed}: found ${r.found} of ${r.visible}`);
    assert.strictEqual(r.wrong, 0, `seed ${seed}: ${r.wrong} isolated LEDs misplaced`);
    assert.strictEqual(r.ghosts, 0, `seed ${seed}: ${r.ghosts} hidden LEDs reported`);
  }
});

test('refuses to finish with frames missing', () => {
  const decoder = new BinaryDecoder({ width: 4, height: 4, leds: 400 });
  assert.throws(() => decoder.finish(), /Missing frames/);
});

test('a stale frame shows up as a pair with almost no changed pixels', () => {
  const decoder = new BinaryDecoder({ width: 50, height: 50, leds: 400 });
  const frame = new Uint8ClampedArray(50 * 50).fill(120);
  assert.strictEqual(decoder.addPair(0, frame, frame), 0);
});
