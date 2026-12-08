import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Analysis,
  countEnabled,
  demoSquare,
  enableLoudest,
  noteName,
  ShortTimeSpectrum,
} from '../dsp.js';

const SAMPLE_RATE = 48000;
const TIGHT = 1e-9;

function naiveDft(signal) {
  const n = signal.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    for (let t = 0; t < n; t++) {
      const angle = (-2 * Math.PI * k * t) / n;
      re[k] += signal[t] * Math.cos(angle);
      im[k] += signal[t] * Math.sin(angle);
    }
  }
  return { re, im };
}

function pseudoRandomSignal(n) {
  const out = new Float64Array(n);
  let state = 12345;
  for (let t = 0; t < n; t++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out[t] = state / 1073741824 - 1;
  }
  return out;
}

function maxAbsDifference(a, b) {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

for (const n of [7, 12, 100, 441]) {
  test(`spectrum matches a naive DFT for length ${n}`, () => {
    const signal = pseudoRandomSignal(n);
    const analysis = new Analysis(signal);
    const expected = naiveDft(signal);
    assert.ok(maxAbsDifference(analysis.specRe, expected.re) < TIGHT);
    assert.ok(maxAbsDifference(analysis.specIm, expected.im) < TIGHT);
  });
}

for (const n of [SAMPLE_RATE, 44100, 441]) {
  test(`all partials together rebuild the signal exactly (length ${n})`, () => {
    const signal = pseudoRandomSignal(n);
    const analysis = new Analysis(signal);
    const enabled = new Uint8Array(analysis.partialCount).fill(1);
    const rebuilt = new Float64Array(n);
    analysis.reconstruct(enabled, rebuilt);
    assert.ok(maxAbsDifference(rebuilt, signal) < TIGHT);
    assert.ok(
      Math.abs(analysis.enabledEnergy(enabled) - analysis.totalEnergy) < TIGHT,
    );
  });
}

test('a pure 440 Hz cosine is one partial at bin 440 with its phase', () => {
  const amplitude = 0.5;
  const phase = 0.7;
  const signal = new Float64Array(SAMPLE_RATE);
  for (let t = 0; t < signal.length; t++) {
    signal[t] = amplitude * Math.cos((2 * Math.PI * 440 * t) / SAMPLE_RATE + phase);
  }
  const analysis = new Analysis(signal);
  assert.equal(analysis.partialCount, SAMPLE_RATE / 2 + 1);
  assert.equal(analysis.ranked[0], 440);
  assert.ok(Math.abs(analysis.amplitude[440] - amplitude) < TIGHT);
  assert.ok(Math.abs(analysis.phase[440] - phase) < TIGHT);
  assert.ok(analysis.amplitude[analysis.ranked[1]] < TIGHT);
  assert.ok(Math.abs(analysis.partialValue(440, 100) - signal[100]) < TIGHT);
});

test('removing one partial removes exactly that sine wave', () => {
  const signal = new Float64Array(SAMPLE_RATE);
  for (let t = 0; t < signal.length; t++) {
    const seconds = t / SAMPLE_RATE;
    signal[t] =
      0.4 * Math.sin(2 * Math.PI * 200 * seconds) +
      0.3 * Math.sin(2 * Math.PI * 1000 * seconds);
  }
  const analysis = new Analysis(signal);
  const enabled = new Uint8Array(analysis.partialCount).fill(1);
  enabled[1000] = 0;
  const rebuilt = new Float64Array(SAMPLE_RATE);
  analysis.reconstruct(enabled, rebuilt);
  for (let t = 0; t < SAMPLE_RATE; t += 997) {
    const expected = 0.4 * Math.sin((2 * Math.PI * 200 * t) / SAMPLE_RATE);
    assert.ok(Math.abs(rebuilt[t] - expected) < TIGHT);
  }
});

test('DC offset and Nyquist are scaled as single partials', () => {
  const signal = new Float64Array(SAMPLE_RATE);
  for (let t = 0; t < signal.length; t++) signal[t] = 0.25 + 0.1 * (t % 2 === 0 ? 1 : -1);
  const analysis = new Analysis(signal);
  assert.ok(Math.abs(analysis.amplitude[0] - 0.25) < TIGHT);
  assert.ok(Math.abs(analysis.amplitude[SAMPLE_RATE / 2] - 0.1) < TIGHT);
});

test('a square wave is its odd harmonics, loudest first', () => {
  const analysis = new Analysis(demoSquare(SAMPLE_RATE));
  const loudest = Array.from(analysis.ranked.slice(0, 4));
  assert.deepEqual(loudest, [220, 660, 1100, 1540]);
  assert.ok(analysis.amplitude[440] < 1e-3);
  // Harmonic h of a square wave has 1/h the amplitude of the fundamental.
  const ratio = analysis.amplitude[660] / analysis.amplitude[220];
  assert.ok(Math.abs(ratio - 1 / 3) < 1e-3);
});

test('enableLoudest turns on exactly the requested number of partials', () => {
  const analysis = new Analysis(demoSquare(SAMPLE_RATE));
  const enabled = new Uint8Array(analysis.partialCount).fill(1);
  enableLoudest(analysis, enabled, 3);
  assert.equal(countEnabled(enabled), 3);
  assert.equal(enabled[220] + enabled[660] + enabled[1100], 3);
  enableLoudest(analysis, enabled, Number.MAX_SAFE_INTEGER);
  assert.equal(countEnabled(enabled), analysis.partialCount);
});

test('short slices show a tone only while it is sounding', () => {
  const amplitude = 0.5;
  const toneHz = 1000;
  const sliceSamples = 2048;
  const signal = new Float32Array(SAMPLE_RATE);
  for (let t = 0; t < SAMPLE_RATE / 2; t++) {
    signal[t] = amplitude * Math.sin((2 * Math.PI * toneHz * t) / SAMPLE_RATE);
  }
  const slicer = new ShortTimeSpectrum(sliceSamples);
  const during = new Float32Array(slicer.binCount);
  const after = new Float32Array(slicer.binCount);
  slicer.analyse(signal, SAMPLE_RATE / 4, during, 0);
  slicer.analyse(signal, (3 * SAMPLE_RATE) / 4, after, 0);

  const peakBin = during.indexOf(Math.max(...during));
  assert.equal(peakBin, Math.round(toneHz / (SAMPLE_RATE / sliceSamples)));
  // The tone falls between two slice frequencies, so it reads slightly low.
  assert.ok(during[peakBin] > 0.4 && during[peakBin] <= amplitude + TIGHT);
  assert.ok(Math.max(...after) < TIGHT);

  // The whole-second view of the same signal cannot tell when the tone was on:
  // it reports half the amplitude, for the whole second.
  const whole = new Analysis(signal);
  assert.ok(Math.abs(whole.amplitude[toneHz] - amplitude / 2) < 1e-6);
});

test('note names', () => {
  assert.equal(noteName(440), 'A4');
  assert.equal(noteName(262), 'C4');
  assert.equal(noteName(0), '');
});
