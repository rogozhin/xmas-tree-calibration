/* eslint-env browser */
/* global treeAddress, getStatus */

// Live tuning of white balance and gamma. Needs the firmware with the /correction endpoint.

const COLOR_TUNING_CHANNELS = ['red', 'green', 'blue', 'gamma'];

const colorTuning = {
  isSending: false,
  isChanged: false,
};

function colorTuningInput(name) {
  return document.getElementById(`tune-${name}`);
}
function setColorTuningMessage(text) {
  document.getElementById('tune-message').innerText = text;
}
function treeRequest(path) {
  return fetch(`http://${treeAddress}${path}`, {
    mode: 'no-cors',
    signal: AbortSignal.timeout(5000),
  });
}

function getColorTuningValues() {
  return Object.fromEntries(
    COLOR_TUNING_CHANNELS.map((name) => [name, Number(colorTuningInput(name).value)]),
  );
}

function renderColorTuning() {
  const { red, green, blue, gamma } = getColorTuningValues();
  document.getElementById('tune-red-value').innerText = red;
  document.getElementById('tune-green-value').innerText = green;
  document.getElementById('tune-blue-value').innerText = blue;
  document.getElementById('tune-gamma-value').innerText = gamma.toFixed(1);
  const hex = [red, green, blue].map((v) => v.toString(16).padStart(2, '0')).join('');
  const result = [
    `#define LED_CORRECTION 0x${hex.toUpperCase()}`,
    `#define LED_GAMMA ${gamma.toFixed(1)}f`,
  ];
  document.getElementById('tune-result').innerText = result.join('\n');
}

// The tree answers one request at a time: while it is busy, only the last position is kept
async function sendColorTuning() {
  colorTuning.isChanged = true;
  if (colorTuning.isSending) {
    return;
  }
  colorTuning.isSending = true;
  try {
    while (colorTuning.isChanged) {
      colorTuning.isChanged = false;
      const { red, green, blue, gamma } = getColorTuningValues();
      const query = `red=${red}&green=${green}&blue=${blue}&gamma=${Math.round(gamma * 10)}`;
      // eslint-disable-next-line no-await-in-loop
      await treeRequest(`/correction?${query}`);
    }
    setColorTuningMessage('');
  } catch (err) {
    setColorTuningMessage('The tree does not answer, move a slider to try again');
  } finally {
    colorTuning.isSending = false;
  }
}

async function showTestColor(color) {
  document.getElementById('tune-sample').style.background = `#${color}`;
  try {
    // shuffle would replace the color in 2 minutes; /shuffle only toggles, so check it first
    const status = await getStatus();
    if (status && status.shuffle) {
      await treeRequest('/shuffle');
      document.getElementById('shuffle-1').checked = true;
    }
    await treeRequest(`/color?color=${color}`);
    setColorTuningMessage('');
  } catch (err) {
    setColorTuningMessage('The tree does not answer, choose the color again');
  }
}

// Called from control.js with the answer of /status
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function fillColorTuning(status) {
  if (!status) {
    setColorTuningMessage('The tree does not answer, reload the page to try again');
    return;
  }
  if (!status.correction) {
    setColorTuningMessage('Update the firmware of the tree to use it');
    return;
  }
  for (const name of COLOR_TUNING_CHANNELS) {
    colorTuningInput(name).value = name === 'gamma' ? status.gamma : status.correction[name];
  }
  document.getElementById('tune-controls').disabled = false;
  setColorTuningMessage('');
  renderColorTuning();
}

for (const name of COLOR_TUNING_CHANNELS) {
  colorTuningInput(name).addEventListener('input', () => {
    renderColorTuning();
    sendColorTuning().catch(() => {});
  });
}
document.querySelectorAll(`input[type='radio'][name='tune-color']`).forEach((radio) => {
  radio.addEventListener('change', (event) => {
    showTestColor(event.target.value).catch(() => {});
  });
});
