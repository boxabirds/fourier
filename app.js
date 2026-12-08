import {
  Analysis,
  countEnabled,
  demoChord,
  demoSquare,
  enableLoudest,
  noteName,
  ShortTimeSpectrum,
} from './dsp.js';

// ---- Constants -----------------------------------------------------------

const MS_PER_SECOND = 1000;
const PERCENT = 100;
// Above this share, show an extra decimal so "nearly all" does not read as 100%.
const FINE_SHARE_THRESHOLD = 99;

// Microphone
// The countdown runs after the microphone is open, so it also covers the pop
// and gain ramp a microphone makes when it starts.
const COUNTDOWN_FROM = 3;
const COUNTDOWN_STEP_MS = 700;
const DONE_HOLD_MS = 500;
const MIC_TIMEOUT_MS = 5000;
const WORKLET_URL = 'recorder-worklet.js';
const WORKLET_NAME = 'one-second-recorder';
const WORKLET_START = 'start';

// Playback
const FADE_SECONDS = 0.005;
const TARGET_PEAK = 0.8;
const MAX_PLAYBACK_GAIN = 30;
const MIN_PEAK = 1e-4;
const SOLO_PEAK = 0.25;
const BUILD_GAP_MS = 250;

// Sliders run 0..SLIDER_MAX and map logarithmically onto their range.
const SLIDER_MAX = 1000;
const ZOOM_MIN_MS = 2;
const ZOOM_MAX_MS = 1000;
const ZOOM_DEFAULT_MS = 40;

// Waveform drawing
const WAVE_HEADROOM = 0.9;
const LINE_MODE_MAX_SAMPLES_PER_PX = 2;
const ORIGINAL_LINE_WIDTH = 2.5;
const REBUILT_LINE_WIDTH = 1.5;
const MINI_POINTS_PER_PX = 2;
const MINI_MAX_CYCLES_PER_PX = 0.25;
const MINI_ENVELOPE_ALPHA = 0.6;
const OVERVIEW_REBUILT_ALPHA = 0.85;

// Spectrum drawing
const SPECTRUM_MIN_HZ = 20;
// Headroom above the loudest whole-second bar: at a loud instant the live
// line rises well above the whole-second figure.
const SPECTRUM_TOP_DB = 18;
const SPECTRUM_RANGE_DB = 105;
const SPECTRUM_GRID_DB = 20;
const SPECTRUM_AXIS_PX = 18;
const SPECTRUM_LABEL_PX = 12;
const SPECTRUM_TICKS_HZ = [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const BRUSH_PX = 6;
const DB_PER_DECADE = 20;
const KILO = 1000;

const PARTIAL_ROWS = 12;

// Short slices: the "graphic equaliser" view of the same sound.
const SLICE_SAMPLES = 2048;
const SLICE_HOP = 512;
const SLICE_RANGE_DB = 70;
const SLICE_IMAGE_ROWS = 180;
const SLICE_AXIS_PX = 18;
const SLICE_TICKS_HZ = [100, 1000, 10000];
const SLICE_TIME_TICKS = 5;
const SLICE_RGB = [255, 178, 36];
const RGBA_CHANNELS = 4;
const BYTE_MAX = 255;
const LIVE_LINE_WIDTH = 1.5;

const COLOR = {
  original: '#7f8a99',
  rebuilt: '#ffb224',
  off: '#333b48',
  grid: '#1c222b',
  label: '#6d7684',
  window: 'rgba(255, 178, 36, 0.16)',
  windowEdge: 'rgba(255, 178, 36, 0.7)',
  live: '#ffffff',
  liveFill: 'rgba(255, 255, 255, 0.14)',
  sliceGrid: 'rgba(255, 255, 255, 0.18)',
  sliceLabel: 'rgba(255, 255, 255, 0.75)',
};

// ---- State ---------------------------------------------------------------

const state = {
  audio: null,
  workletReady: null,
  original: null,
  analysis: null,
  enabled: null,
  rebuilt: null,
  removed: null,
  playbackGain: 1,
  waveScale: 1,
  viewCentre: 0.5, // fraction of the second
  viewMs: ZOOM_DEFAULT_MS,
  brush: 'erase',
  playing: null,
  buildToken: 0,
  updateQueued: false,
  busy: false,
  partialRows: [],
  slicer: null,
  sliceFrames: 0,
  sliceData: null, // amplitudes of the rebuilt sound, frame by frame
  sliceReference: 1, // loudest slice amplitude in the recording
  sliceImage: null,
  liveAmplitude: null, // the slice sounding right now
  playhead: null, // position in the second, 0..1, while playing
  ticking: false,
};
window.fourier = state; // for tests and for poking at in the console

const el = (id) => document.getElementById(id);
const ui = {
  record: el('recordBtn'),
  demoSquare: el('demoSquareBtn'),
  demoChord: el('demoChordBtn'),
  status: el('status'),
  stage: el('stage'),
  stageBig: el('stageBig'),
  stageCaption: el('stageCaption'),
  stageBar: el('stageBar'),
  workspace: el('workspace'),
  overview: el('overview'),
  detail: el('detail'),
  zoom: el('zoom'),
  zoomLabel: el('zoomLabel'),
  playOriginal: el('playOriginal'),
  playRebuilt: el('playRebuilt'),
  playRemoved: el('playRemoved'),
  loop: el('loop'),
  stats: el('stats'),
  spectrum: el('spectrum'),
  slices: el('slices'),
  hover: el('hover'),
  brushErase: el('brushErase'),
  brushRestore: el('brushRestore'),
  allOn: el('allOn'),
  allOff: el('allOff'),
  invert: el('invert'),
  loudest: el('loudest'),
  loudestLabel: el('loudestLabel'),
  buildUp: el('buildUp'),
  partials: el('partials'),
  countNote: el('countNote'),
};

const BUILD_LABEL = ui.buildUp.textContent;
const BUILD_STOP_LABEL = '■ Stop';
const numberFormat = new Intl.NumberFormat('en-GB');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

function setStatus(message, isError = false) {
  ui.status.textContent = message;
  ui.status.classList.toggle('error', isError);
}

// The large display that shows exactly when the recorded second starts and ends.
function showStage(phase, big, caption) {
  ui.stage.hidden = false;
  ui.stage.dataset.phase = phase;
  ui.stageBig.textContent = big;
  ui.stageCaption.textContent = caption;
}

function hideStage() {
  ui.stage.hidden = true;
  delete ui.stage.dataset.phase;
}

function runStageBar(durationMs) {
  return ui.stageBar.animate(
    [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }],
    { duration: durationMs, easing: 'linear', fill: 'forwards' },
  );
}

// ---- Slider mappings -----------------------------------------------------

const logMap = (position, low, high) => low * (high / low) ** (position / SLIDER_MAX);
const logUnmap = (value, low, high) =>
  (SLIDER_MAX * Math.log(value / low)) / Math.log(high / low);

function sliderToCount(position) {
  return Math.round(logMap(position, 1, state.analysis.partialCount));
}

function countToSlider(count) {
  return Math.round(logUnmap(Math.max(1, count), 1, state.analysis.partialCount));
}

// ---- Audio context and capture ------------------------------------------

function audioContext() {
  if (!state.audio) state.audio = new AudioContext();
  if (state.audio.state === 'suspended') state.audio.resume();
  return state.audio;
}

async function recordFromMic() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(
      'This page has no microphone access. Open it from http://localhost, not as a file.',
    );
  }
  const audio = audioContext();
  if (!state.workletReady) state.workletReady = audio.audioWorklet.addModule(WORKLET_URL);
  await state.workletReady;

  setStatus('Waiting for the microphone…');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const source = audio.createMediaStreamSource(stream);
  const recorder = new AudioWorkletNode(audio, WORKLET_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: { sampleCount: audio.sampleRate },
  });
  // The recorder writes nothing to its output, so this adds silence. The
  // connection only exists so the graph pulls audio through the recorder.
  source.connect(recorder).connect(audio.destination);

  let bar = null;
  try {
    setStatus('Nothing is being recorded yet. Start your sound when the bar starts.');
    for (let count = COUNTDOWN_FROM; count >= 1; count--) {
      showStage('countdown', String(count), 'Get ready');
      await sleep(COUNTDOWN_STEP_MS);
    }
    showStage('recording', '● REC', 'Recording now, until the bar is full');
    setStatus('Recording now.');
    bar = runStageBar(MS_PER_SECOND);
    ui.record.classList.add('recording');
    const samples = new Promise((resolve, reject) => {
      recorder.port.onmessage = (event) => resolve(event.data);
      setTimeout(
        () => reject(new Error('No audio arrived from the microphone.')),
        MS_PER_SECOND + MIC_TIMEOUT_MS,
      );
    });
    recorder.port.postMessage(WORKLET_START);
    const recorded = await samples;
    bar.finish();
    showStage('done', 'Done', 'One second captured');
    await sleep(DONE_HOLD_MS);
    return recorded;
  } finally {
    bar?.cancel();
    hideStage();
    ui.record.classList.remove('recording');
    source.disconnect();
    recorder.disconnect();
    for (const track of stream.getTracks()) track.stop();
  }
}

async function capture(label, getSignal) {
  if (state.busy) return;
  state.busy = true;
  stopBuildUp();
  stopPlayback();
  for (const button of [ui.record, ui.demoSquare, ui.demoChord]) button.disabled = true;
  try {
    const signal = await getSignal();
    setStatus('Finding the sine waves…');
    await sleep(0); // let the status paint before the transform
    loadSignal(signal);
    setStatus(`${label} Press “Recording” to hear it, then start removing sine waves.`);
  } catch (error) {
    const denied = error.name === 'NotAllowedError' || error.name === 'SecurityError';
    setStatus(
      denied
        ? 'Microphone permission was refused. Allow it in the browser’s site settings, or use a demo.'
        : `Could not capture: ${error.message}`,
      true,
    );
  } finally {
    state.busy = false;
    for (const button of [ui.record, ui.demoSquare, ui.demoChord]) button.disabled = false;
  }
}

function loadSignal(signal) {
  const analysis = new Analysis(signal);
  let peak = 0;
  let peakIndex = 0;
  for (let t = 0; t < signal.length; t++) {
    const magnitude = Math.abs(signal[t]);
    if (magnitude > peak) {
      peak = magnitude;
      peakIndex = t;
    }
  }
  peak = Math.max(peak, MIN_PEAK);

  state.original = signal;
  state.analysis = analysis;
  state.enabled = new Uint8Array(analysis.partialCount).fill(1);
  state.rebuilt = new Float32Array(signal.length);
  state.removed = new Float32Array(signal.length);
  state.playbackGain = Math.min(MAX_PLAYBACK_GAIN, TARGET_PEAK / peak);
  state.waveScale = WAVE_HEADROOM / peak;
  state.viewCentre = peakIndex / signal.length;

  state.slicer = new ShortTimeSpectrum(SLICE_SAMPLES);
  state.sliceFrames = Math.ceil(signal.length / SLICE_HOP);
  state.sliceData = new Float32Array(state.sliceFrames * state.slicer.binCount);
  state.liveAmplitude = new Float32Array(state.slicer.binCount);
  state.sliceImage = document.createElement('canvas');
  state.sliceImage.width = state.sliceFrames;
  state.sliceImage.height = SLICE_IMAGE_ROWS;
  computeSlices(signal);
  let reference = MIN_PEAK;
  for (let i = 0; i < state.sliceData.length; i++) {
    if (state.sliceData[i] > reference) reference = state.sliceData[i];
  }
  state.sliceReference = reference;

  ui.workspace.hidden = false;
  ui.loudest.value = SLIDER_MAX;
  ui.countNote.textContent =
    `This recording is ${numberFormat.format(signal.length)} samples, which is exactly ` +
    `${numberFormat.format(analysis.partialCount)} sine waves: one at every whole number of Hz ` +
    `from 0 to ${numberFormat.format(analysis.partialCount - 1)}.`;
  buildPartialRows();
  update();
}

// ---- Selection edits -----------------------------------------------------

function editSelection(change) {
  if (!state.analysis) return;
  stopBuildUp();
  change(state.enabled);
  scheduleUpdate();
}

function scheduleUpdate() {
  if (state.updateQueued) return;
  state.updateQueued = true;
  requestAnimationFrame(() => {
    state.updateQueued = false;
    update();
  });
}

function update() {
  const { analysis, enabled, original, rebuilt, removed } = state;
  if (!analysis) return;
  analysis.reconstruct(enabled, rebuilt);
  for (let t = 0; t < original.length; t++) removed[t] = original[t] - rebuilt[t];
  computeSlices(rebuilt);
  renderSliceImage();

  const on = countEnabled(enabled);
  const share =
    analysis.totalEnergy > 0
      ? (PERCENT * analysis.enabledEnergy(enabled)) / analysis.totalEnergy
      : 0;
  ui.stats.replaceChildren(
    bold(numberFormat.format(on)),
    ` of ${numberFormat.format(analysis.partialCount)} sine waves on · `,
    bold(`${share.toFixed(share > FINE_SHARE_THRESHOLD && share < PERCENT ? 2 : 1)}%`),
    ' of the sound’s energy',
  );
  ui.loudestLabel.textContent = `${numberFormat.format(sliderToCount(Number(ui.loudest.value)))} sine waves`;

  drawWaves();
  drawSpectrum();
  drawSlices();
  syncPartialRows();
  refreshPlayback();
}

function bold(text) {
  const node = document.createElement('b');
  node.textContent = text;
  return node;
}

// ---- Canvas helpers ------------------------------------------------------

function fit(canvas) {
  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(rect.width * ratio));
  const height = Math.max(1, Math.round(rect.height * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, rect.width, rect.height);
  return { context, width: rect.width, height: rect.height };
}

// Draw `count` samples of `data` starting at `start` across the full width.
// Zoomed in, this is a line through the samples; zoomed out, a min/max
// column per pixel.
function drawTrace(context, data, start, count, width, height, scale, color, lineWidth) {
  const mid = height / 2;
  const samplesPerPx = count / width;
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  context.beginPath();
  if (samplesPerPx <= LINE_MODE_MAX_SAMPLES_PER_PX) {
    for (let i = 0; i < count; i++) {
      const x = (i / (count - 1)) * width;
      const y = mid - data[start + i] * scale * mid;
      if (i === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
  } else {
    for (let x = 0; x < width; x++) {
      const from = start + Math.floor(x * samplesPerPx);
      const to = Math.min(start + count, start + Math.floor((x + 1) * samplesPerPx) + 1);
      let low = Infinity;
      let high = -Infinity;
      for (let i = from; i < to; i++) {
        const value = data[i];
        if (value < low) low = value;
        if (value > high) high = value;
      }
      context.moveTo(x + 0.5, mid - high * scale * mid - 0.5);
      context.lineTo(x + 0.5, mid - low * scale * mid + 0.5);
    }
  }
  context.stroke();
}

function viewWindow() {
  const total = state.original.length;
  const count = clamp(Math.round((state.viewMs / MS_PER_SECOND) * total), 2, total);
  const start = clamp(Math.round(state.viewCentre * total - count / 2), 0, total - count);
  return { start, count };
}

function drawWaves() {
  const { original, rebuilt, waveScale } = state;
  const total = original.length;
  const { start, count } = viewWindow();

  const overview = fit(ui.overview);
  drawTrace(overview.context, original, 0, total, overview.width, overview.height, waveScale, COLOR.original, 1);
  overview.context.globalAlpha = OVERVIEW_REBUILT_ALPHA;
  drawTrace(overview.context, rebuilt, 0, total, overview.width, overview.height, waveScale, COLOR.rebuilt, 1);
  overview.context.globalAlpha = 1;
  const windowX = (start / total) * overview.width;
  const windowWidth = Math.max(2, (count / total) * overview.width);
  overview.context.fillStyle = COLOR.window;
  overview.context.fillRect(windowX, 0, windowWidth, overview.height);
  overview.context.strokeStyle = COLOR.windowEdge;
  overview.context.lineWidth = 1;
  overview.context.strokeRect(windowX + 0.5, 0.5, windowWidth - 1, overview.height - 1);
  drawPlayhead(overview.context, overview.width, overview.height);

  const detail = fit(ui.detail);
  detail.context.strokeStyle = COLOR.grid;
  detail.context.lineWidth = 1;
  detail.context.beginPath();
  detail.context.moveTo(0, detail.height / 2);
  detail.context.lineTo(detail.width, detail.height / 2);
  detail.context.stroke();
  detail.context.lineJoin = 'round';
  drawTrace(detail.context, original, start, count, detail.width, detail.height, waveScale, COLOR.original, ORIGINAL_LINE_WIDTH);
  drawTrace(detail.context, rebuilt, start, count, detail.width, detail.height, waveScale, COLOR.rebuilt, REBUILT_LINE_WIDTH);

  ui.zoomLabel.textContent = `${formatMs(state.viewMs)} ms`;
}

function formatMs(ms) {
  return ms < 10 ? ms.toFixed(1) : String(Math.round(ms));
}

// ---- Spectrum ------------------------------------------------------------

function hzPerPartial() {
  return state.audio.sampleRate / state.original.length;
}

function nyquistHz() {
  return (state.analysis.partialCount - 1) * hzPerPartial();
}

function xToHz(x, width) {
  return SPECTRUM_MIN_HZ * (nyquistHz() / SPECTRUM_MIN_HZ) ** (x / width);
}

function hzToX(hz, width) {
  return (width * Math.log(hz / SPECTRUM_MIN_HZ)) / Math.log(nyquistHz() / SPECTRUM_MIN_HZ);
}

// Partials covered by the pixel columns xFrom..xTo. The left edge of the
// chart also stands for everything below the lowest frequency drawn.
function partialsAt(xFrom, xTo, width) {
  const last = state.analysis.partialCount - 1;
  const step = hzPerPartial();
  const low = xFrom <= 0 ? 0 : clamp(Math.round(xToHz(xFrom, width) / step), 0, last);
  const high = xTo >= width ? last : clamp(Math.round(xToHz(xTo, width) / step) - 1, low, last);
  return { low, high };
}

function relativeDb(amplitude) {
  const loudest = state.analysis.amplitude[state.analysis.ranked[0]];
  if (amplitude <= 0 || loudest <= 0) return -Infinity;
  return DB_PER_DECADE * Math.log10(amplitude / loudest);
}

function drawSpectrum() {
  const { analysis, enabled } = state;
  const { context, width, height } = fit(ui.spectrum);
  const plotHeight = height - SPECTRUM_AXIS_PX;
  const dbToY = (db) =>
    clamp(((SPECTRUM_TOP_DB - db) / SPECTRUM_RANGE_DB) * plotHeight, 0, plotHeight);

  context.font = '11px ui-sans-serif, system-ui, sans-serif';
  context.fillStyle = COLOR.label;
  context.strokeStyle = COLOR.grid;
  context.lineWidth = 1;
  context.beginPath();
  for (let db = 0; db > SPECTRUM_TOP_DB - SPECTRUM_RANGE_DB; db -= SPECTRUM_GRID_DB) {
    const y = Math.round(dbToY(db)) + 0.5;
    context.moveTo(0, y);
    context.lineTo(width, y);
    // Labels sit above their grid line, except where that would clip.
    context.fillText(`${db} dB`, 4, y < SPECTRUM_LABEL_PX ? y + SPECTRUM_LABEL_PX : y - 3);
  }
  context.textAlign = 'center';
  for (const hz of SPECTRUM_TICKS_HZ) {
    if (hz >= nyquistHz()) continue;
    const x = Math.round(hzToX(hz, width)) + 0.5;
    context.moveTo(x, 0);
    context.lineTo(x, plotHeight);
    context.fillText(hz >= KILO ? `${hz / KILO} kHz` : `${hz} Hz`, x, height - 5);
  }
  context.textAlign = 'left';
  context.stroke();

  for (let x = 0; x < width; x++) {
    const { low, high } = partialsAt(x, x + 1, width);
    let loudestAny = 0;
    let loudestOn = 0;
    for (let k = low; k <= high; k++) {
      const amplitude = analysis.amplitude[k];
      if (amplitude > loudestAny) loudestAny = amplitude;
      if (enabled[k] !== 0 && amplitude > loudestOn) loudestOn = amplitude;
    }
    const yAny = dbToY(relativeDb(loudestAny));
    const yOn = dbToY(relativeDb(loudestOn));
    if (yAny < yOn) {
      context.fillStyle = COLOR.off;
      context.fillRect(x, yAny, 1, plotHeight - yAny);
    }
    if (yOn < plotHeight) {
      context.fillStyle = COLOR.rebuilt;
      context.fillRect(x, yOn, 1, plotHeight - yOn);
    }
  }
  drawLiveLine(context, width, plotHeight, dbToY);
}

// While something plays: the spectrum of the short slice sounding right now,
// on the same axes as the whole-second bars.
function drawLiveLine(context, width, plotHeight, dbToY) {
  const playing = state.playing;
  if (!playing || state.playhead === null) return;
  const { slicer, liveAmplitude } = state;
  slicer.analyse(playing.data, Math.round(state.playhead * playing.data.length), liveAmplitude, 0);
  context.beginPath();
  context.moveTo(0, plotHeight);
  for (let x = 0; x <= width; x++) {
    context.lineTo(x, dbToY(relativeDb(sliceAmplitudeAt(liveAmplitude, 0, xToHz(x, width)))));
  }
  context.lineTo(width, plotHeight);
  context.closePath();
  context.fillStyle = COLOR.liveFill;
  context.fill();
  context.strokeStyle = COLOR.live;
  context.lineWidth = LIVE_LINE_WIDTH;
  context.stroke();
}

// ---- Short slices --------------------------------------------------------

function sliceHz() {
  return state.audio.sampleRate / SLICE_SAMPLES;
}

// Amplitude at any frequency, read between the two nearest slice frequencies.
function sliceAmplitudeAt(amplitudes, offset, hz) {
  const last = state.slicer.binCount - 1;
  const position = clamp(hz / sliceHz(), 0, last);
  const lower = Math.floor(position);
  const upper = Math.min(last, lower + 1);
  const mix = position - lower;
  return amplitudes[offset + lower] * (1 - mix) + amplitudes[offset + upper] * mix;
}

function computeSlices(signal) {
  const { slicer, sliceData, sliceFrames } = state;
  for (let frame = 0; frame < sliceFrames; frame++) {
    slicer.analyse(signal, frame * SLICE_HOP + SLICE_HOP / 2, sliceData, frame * slicer.binCount);
  }
}

// One pixel per slice across, pitch upward on a log scale, brightness = loudness.
function renderSliceImage() {
  const { sliceData, sliceFrames, sliceReference, slicer } = state;
  const context = state.sliceImage.getContext('2d');
  const pixels = context.createImageData(sliceFrames, SLICE_IMAGE_ROWS);
  const span = nyquistHz() / SPECTRUM_MIN_HZ;
  for (let row = 0; row < SLICE_IMAGE_ROWS; row++) {
    const hz = SPECTRUM_MIN_HZ * span ** (1 - (row + 0.5) / SLICE_IMAGE_ROWS);
    for (let frame = 0; frame < sliceFrames; frame++) {
      const amplitude = sliceAmplitudeAt(sliceData, frame * slicer.binCount, hz);
      const db = amplitude > 0 ? DB_PER_DECADE * Math.log10(amplitude / sliceReference) : -Infinity;
      const brightness = clamp(1 + db / SLICE_RANGE_DB, 0, 1);
      const at = (row * sliceFrames + frame) * RGBA_CHANNELS;
      pixels.data[at] = SLICE_RGB[0] * brightness;
      pixels.data[at + 1] = SLICE_RGB[1] * brightness;
      pixels.data[at + 2] = SLICE_RGB[2] * brightness;
      pixels.data[at + 3] = BYTE_MAX;
    }
  }
  context.putImageData(pixels, 0, 0);
}

function drawSlices() {
  const { context, width, height } = fit(ui.slices);
  const plotHeight = height - SLICE_AXIS_PX;
  context.imageSmoothingEnabled = true;
  context.drawImage(state.sliceImage, 0, 0, width, plotHeight);

  context.font = '11px ui-sans-serif, system-ui, sans-serif';
  context.strokeStyle = COLOR.sliceGrid;
  context.lineWidth = 1;
  context.beginPath();
  context.fillStyle = COLOR.sliceLabel;
  for (const hz of SLICE_TICKS_HZ) {
    if (hz >= nyquistHz()) continue;
    const y = Math.round(plotHeight - hzToX(hz, plotHeight)) + 0.5;
    context.moveTo(0, y);
    context.lineTo(width, y);
    context.fillText(hz >= KILO ? `${hz / KILO} kHz` : `${hz} Hz`, 4, y - 3);
  }
  context.stroke();
  context.fillStyle = COLOR.label;
  for (let tick = 0; tick <= SLICE_TIME_TICKS; tick++) {
    const fraction = tick / SLICE_TIME_TICKS;
    context.textAlign = tick === 0 ? 'left' : tick === SLICE_TIME_TICKS ? 'right' : 'center';
    context.fillText(`${fraction.toFixed(1)} s`, fraction * width, height - 5);
  }
  context.textAlign = 'left';
  drawPlayhead(context, width, plotHeight);
}

// ---- Play position -------------------------------------------------------

function drawPlayhead(context, width, height) {
  if (state.playhead === null) return;
  const x = Math.round(state.playhead * width) + 0.5;
  context.strokeStyle = COLOR.live;
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(x, 0);
  context.lineTo(x, height);
  context.stroke();
}

// Where in the second the sound coming out of the speaker is, 0..1.
function playheadFraction() {
  const playing = state.playing;
  if (!playing) return null;
  const heard = state.audio.currentTime - playing.startedAt - (state.audio.outputLatency || 0);
  const duration = playing.duration;
  if (playing.loop) return (((heard % duration) + duration) % duration) / duration;
  return clamp(heard / duration, 0, 1);
}

function startTicker() {
  if (state.ticking) return;
  state.ticking = true;
  requestAnimationFrame(tick);
}

function tick() {
  state.playhead = playheadFraction();
  drawWaves();
  drawSpectrum();
  drawSlices();
  if (state.playhead === null) {
    state.ticking = false;
    return;
  }
  requestAnimationFrame(tick);
}

function loudestPartialAt(x, width) {
  const { low, high } = partialsAt(x, x + 1, width);
  let best = low;
  for (let k = low; k <= high; k++) {
    if (state.analysis.amplitude[k] > state.analysis.amplitude[best]) best = k;
  }
  return best;
}

function describePartial(k) {
  const hz = k * hzPerPartial();
  const db = relativeDb(state.analysis.amplitude[k]);
  const level = Number.isFinite(db) ? `${db.toFixed(0)} dB` : 'silent';
  const note = hz >= SPECTRUM_MIN_HZ ? ` · ${noteName(hz)}` : '';
  return `${numberFormat.format(Math.round(hz))} Hz${note} · ${level} · ${state.enabled[k] ? 'on' : 'off'}`;
}

let brushLastX = null;

function brush(event) {
  const rect = ui.spectrum.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const from = Math.min(brushLastX ?? x, x) - BRUSH_PX / 2;
  const to = Math.max(brushLastX ?? x, x) + BRUSH_PX / 2;
  brushLastX = x;
  const erase = (state.brush === 'erase') !== event.shiftKey;
  const { low, high } = partialsAt(from, to, rect.width);
  editSelection((enabled) => enabled.fill(erase ? 0 : 1, low, high + 1));
}

// ---- Partial rows --------------------------------------------------------

function buildPartialRows() {
  const { analysis } = state;
  state.partialRows = [];
  ui.partials.replaceChildren();
  const rows = Math.min(PARTIAL_ROWS, analysis.partialCount);
  for (let rank = 0; rank < rows; rank++) {
    const k = analysis.ranked[rank];
    if (analysis.amplitude[k] <= 0) break;
    const hz = k * hzPerPartial();

    const row = document.createElement('label');
    row.className = 'partial';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.addEventListener('change', () =>
      editSelection((enabled) => {
        enabled[k] = toggle.checked ? 1 : 0;
      }),
    );
    const frequency = document.createElement('span');
    frequency.className = 'hz';
    frequency.textContent = `${numberFormat.format(Math.round(hz))} Hz`;
    const note = document.createElement('span');
    note.textContent = hz >= SPECTRUM_MIN_HZ ? noteName(hz) : '';
    const level = document.createElement('span');
    level.className = 'level';
    level.textContent = `${relativeDb(analysis.amplitude[k]).toFixed(0)} dB`;
    const canvas = document.createElement('canvas');
    const solo = document.createElement('button');
    solo.type = 'button';
    solo.textContent = '▶ Solo';
    solo.addEventListener('click', (event) => {
      event.preventDefault();
      togglePlayback(`solo-${k}`, solo);
    });

    row.append(toggle, frequency, note, level, canvas, solo);
    ui.partials.append(row);
    state.partialRows.push({ k, row, toggle, canvas, solo });
  }
}

function syncPartialRows() {
  const { analysis, enabled } = state;
  const { start, count } = viewWindow();
  const loudest = analysis.amplitude[analysis.ranked[0]];
  for (const { k, row, toggle, canvas } of state.partialRows) {
    const on = enabled[k] !== 0;
    toggle.checked = on;
    row.classList.toggle('off', !on);

    const { context, width, height } = fit(canvas);
    const mid = height / 2;
    const scale = (WAVE_HEADROOM * mid) / loudest;
    const cyclesPerPx = (k * count) / analysis.length / width;
    context.strokeStyle = on ? COLOR.rebuilt : COLOR.off;
    context.fillStyle = context.strokeStyle;
    if (cyclesPerPx > MINI_MAX_CYCLES_PER_PX) {
      // Too many cycles to draw honestly at this zoom: show the envelope.
      const reach = analysis.amplitude[k] * scale;
      context.globalAlpha = MINI_ENVELOPE_ALPHA;
      context.fillRect(0, mid - reach, width, Math.max(1, 2 * reach));
      context.globalAlpha = 1;
      continue;
    }
    const points = Math.round(width * MINI_POINTS_PER_PX);
    context.lineWidth = 1.5;
    context.beginPath();
    for (let i = 0; i <= points; i++) {
      const t = start + (i / points) * (count - 1);
      const y = mid - analysis.partialValue(k, t) * scale;
      if (i === 0) context.moveTo(0, y);
      else context.lineTo((i / points) * width, y);
    }
    context.stroke();
  }
}

// ---- Playback ------------------------------------------------------------

function playbackSource(kind) {
  if (kind === 'original') return { data: state.original, gain: state.playbackGain };
  if (kind === 'rebuilt') return { data: state.rebuilt, gain: state.playbackGain };
  if (kind === 'removed') return { data: state.removed, gain: state.playbackGain };
  // 'solo-<k>': one partial on its own, at a fixed audible level.
  const k = Number(kind.slice(kind.indexOf('-') + 1));
  const { analysis } = state;
  const data = new Float32Array(analysis.length);
  const amplitude = analysis.amplitude[k];
  for (let t = 0; t < data.length; t++) data[t] = analysis.partialValue(k, t);
  return { data, gain: amplitude > 0 ? SOLO_PEAK / amplitude : 0 };
}

function stopPlayback() {
  const playing = state.playing;
  if (!playing) return;
  state.playing = null;
  const now = state.audio.currentTime;
  playing.source.onended = null;
  playing.gainNode.gain.cancelScheduledValues(now);
  playing.gainNode.gain.setValueAtTime(playing.gainNode.gain.value, now);
  playing.gainNode.gain.linearRampToValueAtTime(0, now + FADE_SECONDS);
  playing.source.stop(now + FADE_SECONDS);
  playing.button?.classList.remove('playing');
}

function startPlayback(kind, button, { offset = 0, loop = ui.loop.checked } = {}) {
  stopPlayback();
  const audio = audioContext();
  const { data, gain } = playbackSource(kind);
  const buffer = audio.createBuffer(1, data.length, audio.sampleRate);
  buffer.copyToChannel(data, 0);
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.loop = loop;
  const gainNode = audio.createGain();
  const now = audio.currentTime;
  gainNode.gain.setValueAtTime(0, now);
  gainNode.gain.linearRampToValueAtTime(gain, now + FADE_SECONDS);
  if (!loop) {
    const end = now + buffer.duration - offset;
    if (end - FADE_SECONDS > now + FADE_SECONDS) {
      gainNode.gain.setValueAtTime(gain, end - FADE_SECONDS);
      gainNode.gain.linearRampToValueAtTime(0, end);
    }
  }
  source.connect(gainNode).connect(audio.destination);
  source.start(now, offset);

  const playing = { kind, button, data, source, gainNode, loop, startedAt: now - offset, duration: buffer.duration };
  source.onended = () => {
    if (state.playing !== playing) return;
    state.playing = null;
    button?.classList.remove('playing');
  };
  state.playing = playing;
  button?.classList.add('playing');
  startTicker();
}

function togglePlayback(kind, button) {
  if (!state.analysis) return;
  const wasPlaying = state.playing?.kind === kind;
  stopBuildUp();
  if (wasPlaying) stopPlayback();
  else startPlayback(kind, button);
}

// After the selection changes, swap the new sound in at the same position so
// edits are heard immediately.
function refreshPlayback() {
  const playing = state.playing;
  if (!playing || (playing.kind !== 'rebuilt' && playing.kind !== 'removed')) return;
  let offset = state.audio.currentTime - playing.startedAt;
  if (playing.loop) offset %= playing.duration;
  else if (offset >= playing.duration - 2 * FADE_SECONDS) return;
  startPlayback(playing.kind, playing.button, { offset, loop: playing.loop });
}

// ---- Build-up ------------------------------------------------------------

function stopBuildUp() {
  state.buildToken++;
  ui.buildUp.textContent = BUILD_LABEL;
}

async function buildUp() {
  const { analysis } = state;
  stopBuildUp();
  const token = state.buildToken;
  ui.buildUp.textContent = BUILD_STOP_LABEL;
  const counts = [];
  for (let count = 1; count < analysis.partialCount; count *= 2) counts.push(count);
  counts.push(analysis.partialCount);

  for (const count of counts) {
    enableLoudest(analysis, state.enabled, count);
    ui.loudest.value = countToSlider(count);
    stopPlayback();
    update();
    startPlayback('rebuilt', ui.playRebuilt, { loop: false });
    await sleep(MS_PER_SECOND + BUILD_GAP_MS);
    if (state.buildToken !== token) return;
  }
  ui.buildUp.textContent = BUILD_LABEL;
}

// ---- Wiring --------------------------------------------------------------

ui.record.addEventListener('click', () => capture('Recorded.', recordFromMic));
ui.demoSquare.addEventListener('click', () =>
  capture('Square wave loaded.', () => demoSquare(audioContext().sampleRate)),
);
ui.demoChord.addEventListener('click', () =>
  capture('Plucked chord loaded.', () => demoChord(audioContext().sampleRate)),
);

ui.playOriginal.addEventListener('click', () => togglePlayback('original', ui.playOriginal));
ui.playRebuilt.addEventListener('click', () => togglePlayback('rebuilt', ui.playRebuilt));
ui.playRemoved.addEventListener('click', () => togglePlayback('removed', ui.playRemoved));
ui.loop.addEventListener('change', () => {
  stopBuildUp();
  stopPlayback();
});

ui.allOn.addEventListener('click', () => {
  ui.loudest.value = SLIDER_MAX;
  editSelection((enabled) => enabled.fill(1));
});
ui.allOff.addEventListener('click', () => editSelection((enabled) => enabled.fill(0)));
ui.invert.addEventListener('click', () =>
  editSelection((enabled) => {
    for (let k = 0; k < enabled.length; k++) enabled[k] = enabled[k] ? 0 : 1;
  }),
);
ui.loudest.addEventListener('input', () =>
  editSelection((enabled) =>
    enableLoudest(state.analysis, enabled, sliderToCount(Number(ui.loudest.value))),
  ),
);
ui.buildUp.addEventListener('click', () => {
  if (ui.buildUp.textContent === BUILD_STOP_LABEL) {
    stopBuildUp();
    stopPlayback();
  } else {
    buildUp();
  }
});

function setBrush(mode) {
  state.brush = mode;
  ui.brushErase.setAttribute('aria-pressed', String(mode === 'erase'));
  ui.brushRestore.setAttribute('aria-pressed', String(mode === 'restore'));
}
ui.brushErase.addEventListener('click', () => setBrush('erase'));
ui.brushRestore.addEventListener('click', () => setBrush('restore'));

ui.spectrum.addEventListener('pointerdown', (event) => {
  ui.spectrum.setPointerCapture(event.pointerId);
  brushLastX = null;
  brush(event);
});
ui.spectrum.addEventListener('pointermove', (event) => {
  if (!state.analysis) return;
  if (ui.spectrum.hasPointerCapture(event.pointerId)) brush(event);
  const rect = ui.spectrum.getBoundingClientRect();
  const x = clamp(event.clientX - rect.left, 0, rect.width - 1);
  ui.hover.textContent = describePartial(loudestPartialAt(x, rect.width));
});
ui.spectrum.addEventListener('pointerleave', () => {
  ui.hover.textContent = ' ';
});

function moveView(event) {
  const rect = ui.overview.getBoundingClientRect();
  state.viewCentre = clamp((event.clientX - rect.left) / rect.width, 0, 1);
  drawWaves();
  syncPartialRows();
}
ui.overview.addEventListener('pointerdown', (event) => {
  ui.overview.setPointerCapture(event.pointerId);
  moveView(event);
});
ui.overview.addEventListener('pointermove', (event) => {
  if (ui.overview.hasPointerCapture(event.pointerId)) moveView(event);
});

ui.zoom.value = Math.round(logUnmap(ZOOM_DEFAULT_MS, ZOOM_MIN_MS, ZOOM_MAX_MS));
ui.zoom.addEventListener('input', () => {
  state.viewMs = logMap(Number(ui.zoom.value), ZOOM_MIN_MS, ZOOM_MAX_MS);
  if (!state.analysis) return;
  drawWaves();
  syncPartialRows();
});

new ResizeObserver(() => {
  if (!state.analysis || ui.workspace.hidden) return;
  drawWaves();
  drawSpectrum();
  drawSlices();
  syncPartialRows();
}).observe(ui.workspace);
