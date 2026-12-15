/* eslint-disable no-console */
/* eslint-env browser */
/* global BinaryDecoder, videoData, processParams, calibrationData, leds */

// Binary-pattern calibration: instead of lighting LEDs one by one (one capture per LED),
// the tree shows each bit of every LED's index at once, plus the inverse frame, and
// the decoder works out which LED every bright pixel belongs to. For 400 LEDs that is
// 20 captures per angle instead of 400. Needs the firmware's /calbits endpoint.
//
// Results go to calibrationData.data[angle][led] in the same format as the
// one-by-one mode, so process/positions.ts works unchanged. The angle comes from the
// page's own "angle" box (a rough guess is enough: the solver measures the real turn)
// and steps forward after each capture.

const binaryCalibration = {
  running: false,
  syncContrast: 40, // a pixel counts as changed between frames only above this (well over camera noise)
  minChangedPixels: 50, // fewer changed pixels: the new pattern has not reached the camera yet
  stillPixels: 20, // a frame is steady when at most this many pixels still change (or 3x camera noise)
  timeoutMs: 3000,
};

function binaryStatus(text) {
  document.getElementById('binary-status').innerText = text;
}

function binaryTreeAddress() {
  return document.getElementById('fp-tree-address').value || processParams.treeAddress;
}

function binaryLedColor() {
  const value = document.getElementById('bc-color').value.trim();
  return /^[0-9a-fA-F]{3}$/.test(value) ? value : 'FFF';
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Resolves after `count` new frames reached the video element.
function nextFrames(video, count) {
  let chain = Promise.resolve();
  for (let i = 0; i < count; i++) {
    chain = chain.then(
      () =>
        new Promise((resolve) => {
          if (video.requestVideoFrameCallback) {
            video.requestVideoFrameCallback(() => resolve());
          } else {
            setTimeout(resolve, 1000 / 30);
          }
        }),
    );
  }
  return chain;
}

// The board answers only after FastLED.show(), so once fetch resolves the LEDs are set.
function setTreePattern(bit, inverse) {
  const params = bit === null ? 'off=1' : `bit=${bit}&inv=${inverse ? 1 : 0}&color=${binaryLedColor()}`;
  return fetch(`http://${binaryTreeAddress()}/calbits?${params}&`, { mode: 'no-cors' });
}

function createGrabber(video) {
  const width = video.videoWidth;
  const height = video.videoHeight;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const channel = calibrationData.color;

  return function grab(target) {
    ctx.drawImage(video, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    for (let p = 0, q = 0; p < target.length; p++, q += 4) {
      let v;
      if (channel === 'red') {
        v = data[q];
      } else if (channel === 'green') {
        v = data[q + 1];
      } else if (channel === 'blue') {
        v = data[q + 2];
      } else {
        v = (data[q] * 77 + data[q + 1] * 150 + data[q + 2] * 29) >> 8;
      }
      target[p] = v;
    }
    return target;
  };
}

// Shows one pattern and waits until the camera really shows it: the picture has to
// differ from the previous capture and then hold still for one frame (so a frame
// caught halfway through the LED update is never used). Returns the average of the
// last two frames, which also halves sensor noise, and how many pixels still moved.
async function captureTreePattern({ video, grab, size, bit, inverse, extraWaitMs, previous, minChanged, still }) {
  await setTreePattern(bit, inverse);
  if (extraWaitMs) {
    await sleep(extraWaitMs);
  }
  const { syncContrast, timeoutMs } = binaryCalibration;
  const deadline = performance.now() + timeoutMs;
  let last = null;
  let maxChanged = 0;
  let drift = 0;
  let driftLimit = still;
  for (;;) {
    await nextFrames(video, 1);
    const current = grab(new Uint8ClampedArray(size));
    const changed = previous ? countStrongPixels(current, previous, syncContrast) : Infinity;
    maxChanged = Math.max(maxChanged, changed);
    if (last && changed >= minChanged) {
      drift = countStrongPixels(current, last, syncContrast);
      driftLimit = previous ? Math.max(still, changed * 0.05) : still;
      if (drift <= driftLimit) {
        for (let p = 0; p < size; p++) {
          current[p] = (current[p] + last[p] + 1) >> 1;
        }
        return { frame: current, drift };
      }
    }
    last = current;
    if (performance.now() > deadline) {
      const step = bit === null ? 'all LEDs off' : `bit ${bit}${inverse ? ' inverse' : ''}`;
      const numbers = maxChanged < minChanged
        ? `${maxChanged} pixels changed, ${Math.round(minChanged)} needed`
        : `${drift} pixels still changing, ${Math.round(driftLimit)} allowed`;
      throw new Error(
        maxChanged < minChanged
          ? `the camera picture did not change enough after switching the LEDs (${step}: ${numbers}). If the tree itself did not change, check its address and firmware`
          : `the camera picture does not settle (${step}: ${numbers}). Is something moving, or is the camera still adjusting?`,
      );
    }
  }
}

function countStrongPixels(pattern, inverse, minContrast) {
  let strong = 0;
  for (let p = 0; p < pattern.length; p++) {
    const d = pattern[p] - inverse[p];
    if (d >= minContrast || -d >= minContrast) {
      strong++;
    }
  }
  return strong;
}

function drawBinaryResult(video, points) {
  const canvas = document.getElementById('binaryOutput');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.style.display = '';
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#0f0';
  ctx.fillStyle = '#0f0';
  ctx.font = '12px sans-serif';
  points.forEach((p, i) => {
    if (!p) {
      return;
    }
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(3, p.r), 0, 2 * Math.PI);
    ctx.stroke();
    ctx.fillText(String(i), p.x + 5, p.y - 5);
  });
}

async function runBinaryCalibration() {
  if (binaryCalibration.running) {
    return;
  }
  if (!videoData.streaming) {
    binaryStatus('Start the camera first');
    return;
  }
  const video = document.getElementById('videoInput');
  const width = video.videoWidth;
  const height = video.videoHeight;
  const size = width * height;
  const extraWaitMs = Number(document.getElementById('bc-wait').value) || 0;
  const angleInput = document.getElementById('bc-angle');
  const angle = Number(angleInput.value) || 0;
  const decoder = new BinaryDecoder({ width, height, leds });
  const grab = createGrabber(video);
  const button = document.getElementById('performBinaryCalibration');

  binaryCalibration.running = true;
  button.setAttribute('disabled', true);
  videoData.showLive = false;
  const started = performance.now();

  try {
    // dark frame first: it also measures how many pixels the camera changes on its own
    binaryStatus('waiting for the camera');
    const dark = await captureTreePattern({
      video,
      grab,
      size,
      bit: null,
      inverse: false,
      extraWaitMs,
      previous: null,
      minChanged: 0,
      still: Math.max(binaryCalibration.stillPixels, size * 0.001),
    });
    const still = Math.max(binaryCalibration.stillPixels, dark.drift * 3);
    // A stale frame differs from the previous capture only by camera noise, so a real
    // switch is anything well above the noise measured in the latest capture.
    const minChangedAfter = (capture) => Math.max(binaryCalibration.minChangedPixels, capture.drift * 3);
    let minChanged = minChangedAfter(dark);
    let previous = dark.frame;
    for (const [k, bit] of decoder.bits.entries()) {
      binaryStatus(`bit ${k + 1} of ${decoder.bits.length}`);
      const common = { video, grab, size, bit, extraWaitMs, still };
      const pattern = await captureTreePattern({ ...common, inverse: false, previous, minChanged });
      const inverse = await captureTreePattern({
        ...common,
        inverse: true,
        previous: pattern.frame,
        minChanged: minChangedAfter(pattern),
      });
      previous = inverse.frame;
      const strong = decoder.addPair(bit, pattern.frame, inverse.frame);
      minChanged = minChangedAfter(inverse);
      console.log(` >> binary: bit ${bit}, ${strong} changed pixels`);
    }

    const points = decoder.finish();
    const angleData = {};
    points.forEach((p, i) => {
      angleData[i] = p ? [p] : [];
    });
    calibrationData.data[angle] = angleData;
    // the solver uses the frame size as a hint for where the camera's optical centre is
    calibrationData.frame = { width, height };

    const found = points.filter(Boolean).length;
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const step = Number(document.getElementById('bc-step').value) || 0;
    angleInput.value = angle + step;
    binaryStatus(
      `angle ${angle}°: found ${found} of ${leds} LEDs in ${seconds}s. Turn the tree about ${step}° for the next one.`,
    );
    console.log(calibrationData.data);
    drawBinaryResult(video, points);
  } catch (err) {
    binaryStatus(`Failed: ${err.message}`);
    console.error(err);
  } finally {
    await setTreePattern(null).catch(() => {});
    videoData.showLive = true;
    binaryCalibration.running = false;
    button.removeAttribute('disabled');
  }
}

function copyCalibrationData() {
  let text = `export const dataSet = ${JSON.stringify(calibrationData.data, null, 2)};\n`;
  if (calibrationData.frame) {
    text += `export const frame = ${JSON.stringify(calibrationData.frame)};\n`;
  }
  navigator.clipboard.writeText(text).then(
    () => binaryStatus(`Copied data for angles ${Object.keys(calibrationData.data).join(', ')}°`),
    (err) => binaryStatus(`Copy failed: ${err.message}`),
  );
}

document.getElementById('performBinaryCalibration').addEventListener('click', runBinaryCalibration);
document.getElementById('copyCalibrationData').addEventListener('click', copyCalibrationData);

/* eslint-enable no-console */
