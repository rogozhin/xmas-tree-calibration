/* eslint-env browser, node */

// Decodes LED positions from binary-pattern frames.
//
// For every bit b of the LED index (plus one parity bit) the tree shows a pattern
// frame (LEDs whose bit b is 1 are lit) and its inverse. A pixel lit by LED i is
// brighter in the pattern frame exactly when bit b of i is 1, so comparing the two
// frames pixel by pixel recovers the index bit by bit. Background pixels barely
// change between the two frames and are rejected by the contrast threshold; pixels
// where two neighbouring LEDs overlap lose contrast too, so blobs that merge on
// camera still decode to separate LEDs.
//
// Glow on branches and walls is a mix of many LEDs. It can pass the contrast threshold
// and decode to a random index, but its contrast varies a lot from bit to bit, while a
// pixel lit by one LED changes by about the same amount for every bit (minEvenness).
//
// Usage:
//   const decoder = new BinaryDecoder({ width, height, leds: 400 });
//   for each bit of decoder.bits: decoder.addPair(bit, patternFrame, inverseFrame);
//   const points = decoder.finish(); // points[i] = { x, y, r } or null
// Frames are single-channel Uint8Array/Uint8ClampedArray of width * height.

(function (root) {
  const PARITY_BIT = 16; // matches CAL_PARITY_BIT in the firmware

  function parity(v) {
    let p = 0;
    let x = v;
    while (x) {
      p ^= x & 1;
      x >>= 1;
    }
    return p;
  }

  class BinaryDecoder {
    constructor({
      width,
      height,
      leds,
      minContrast = 20, // weakest bit must differ by this much (0..255)
      minEvenness = 0.3, // weakest bit's contrast relative to the strongest bit's
      minPixels = 3, // fewer decoded pixels than this: LED not found
      radiusFactor = 2.5, // keep pixels within this many blob radii of the brightest one
    }) {
      this.width = width;
      this.height = height;
      this.leds = leds;
      this.minContrast = minContrast;
      this.minEvenness = minEvenness;
      this.minPixels = minPixels;
      this.radiusFactor = radiusFactor;
      this.indexBits = Math.max(1, Math.ceil(Math.log2(leds)));
      this.bits = [...Array(this.indexBits).keys(), PARITY_BIT];

      const size = width * height;
      this.code = new Uint16Array(size); // decoded index bits
      this.parityBit = new Uint8Array(size);
      this.minC = new Uint8Array(size).fill(255); // weakest contrast over all bits
      this.maxC = new Uint8Array(size); // strongest contrast over all bits
      this.done = new Set();
    }

    // Returns how many pixels changed strongly between the two frames: a pair with far
    // fewer than the others usually means the camera caught a stale frame.
    addPair(bit, pattern, inverse) {
      const { code, parityBit, minC, maxC, minContrast } = this;
      const mask = bit === PARITY_BIT ? 0 : 1 << bit;
      let strong = 0;
      for (let p = 0; p < code.length; p++) {
        const d = pattern[p] - inverse[p];
        const c = d < 0 ? -d : d;
        if (c < minC[p]) {
          minC[p] = c;
        }
        if (c > maxC[p]) {
          maxC[p] = c;
        }
        if (c >= minContrast) {
          strong++;
        }
        if (d > 0) {
          if (bit === PARITY_BIT) {
            parityBit[p] = 1;
          } else {
            code[p] |= mask;
          }
        }
      }
      this.done.add(bit);
      return strong;
    }

    isValid(p) {
      const c = this.code[p];
      return (
        this.minC[p] >= this.minContrast &&
        this.minC[p] >= this.maxC[p] * this.minEvenness &&
        c < this.leds &&
        parity(c) === this.parityBit[p]
      );
    }

    finish() {
      const missing = this.bits.filter((b) => !this.done.has(b));
      if (missing.length) {
        throw new Error(`Missing frames for bits ${missing.join(', ')}`);
      }
      const { width, leds, code, minC } = this;
      const size = code.length;

      // pass 1: pixel count and brightest (highest contrast) pixel per LED
      const count = new Uint32Array(leds);
      const peakW = new Uint8Array(leds);
      const peakP = new Int32Array(leds).fill(-1);
      for (let p = 0; p < size; p++) {
        if (!this.isValid(p)) {
          continue;
        }
        const id = code[p];
        count[id]++;
        if (minC[p] > peakW[id]) {
          peakW[id] = minC[p];
          peakP[id] = p;
        }
      }

      // pass 2: contrast-weighted centroid of pixels near the peak, so a few
      // misdecoded pixels elsewhere in the image cannot drag the position away
      const sumW = new Float64Array(leds);
      const sumX = new Float64Array(leds);
      const sumY = new Float64Array(leds);
      const near = new Uint32Array(leds);
      const radius2 = new Float64Array(leds);
      for (let id = 0; id < leds; id++) {
        const r = Math.sqrt(count[id] / Math.PI);
        const keep = this.radiusFactor * r + 2;
        radius2[id] = keep * keep;
      }
      for (let p = 0; p < size; p++) {
        if (!this.isValid(p)) {
          continue;
        }
        const id = code[p];
        const peak = peakP[id];
        const x = p % width;
        const y = (p - x) / width;
        const px = peak % width;
        const py = (peak - px) / width;
        const dx = x - px;
        const dy = y - py;
        if (dx * dx + dy * dy > radius2[id]) {
          continue;
        }
        const w = minC[p];
        sumW[id] += w;
        sumX[id] += w * x;
        sumY[id] += w * y;
        near[id]++;
      }

      const points = [];
      for (let id = 0; id < leds; id++) {
        if (near[id] < this.minPixels || !sumW[id]) {
          points.push(null);
          continue;
        }
        points.push({
          x: Number((sumX[id] / sumW[id]).toFixed(3)),
          y: Number((sumY[id] / sumW[id]).toFixed(3)),
          r: Number(Math.sqrt(near[id] / Math.PI).toFixed(3)),
        });
      }
      return points;
    }
  }

  BinaryDecoder.PARITY_BIT = PARITY_BIT;
  BinaryDecoder.parity = parity;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = BinaryDecoder;
  } else {
    root.BinaryDecoder = BinaryDecoder;
  }
})(typeof self !== 'undefined' ? self : this);
