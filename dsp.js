// Fourier analysis and resynthesis of a real signal of arbitrary length.
//
// The page records exactly one second, so the signal length N equals the
// sample rate and partial k is a sine wave of exactly k Hz. N is rarely a
// power of two (48000, 44100), so the transform uses Bluestein's algorithm,
// which turns a length-N DFT into a convolution done with radix-2 FFTs.

const TWO_PI = 2 * Math.PI;
const A4_HZ = 440;
const A4_MIDI = 69;
const SEMITONES_PER_OCTAVE = 12;
const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
// MIDI note 0 is C in octave -1.
const MIDI_OCTAVE_OFFSET = -1;

class Radix2 {
  constructor(size) {
    if (size < 2 || (size & (size - 1)) !== 0) {
      throw new Error(`Radix2 size must be a power of two, got ${size}`);
    }
    this.size = size;
    const half = size >> 1;
    this.cos = new Float64Array(half);
    this.sin = new Float64Array(half);
    for (let i = 0; i < half; i++) {
      const angle = (TWO_PI * i) / size;
      this.cos[i] = Math.cos(angle);
      this.sin[i] = Math.sin(angle);
    }
    this.reversed = new Uint32Array(size);
    const bits = Math.log2(size);
    for (let i = 0; i < size; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) {
        if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      }
      this.reversed[i] = r;
    }
  }

  // In-place transform. sign = -1 is the forward DFT, +1 the unscaled inverse.
  transform(re, im, sign) {
    const { size, cos, sin, reversed } = this;
    for (let i = 0; i < size; i++) {
      const j = reversed[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    for (let span = 1; span < size; span <<= 1) {
      const step = size / (span << 1);
      for (let start = 0; start < size; start += span << 1) {
        for (let k = 0; k < span; k++) {
          const wr = cos[k * step];
          const wi = sign * sin[k * step];
          const a = start + k;
          const b = a + span;
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
  }
}

function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// Length-N complex DFT for any N. All work buffers are allocated once here.
class Bluestein {
  constructor(n) {
    this.n = n;
    const m = nextPowerOfTwo(2 * n - 1);
    this.m = m;
    this.fft = new Radix2(m);
    // chirp[k] = exp(-i * pi * k^2 / n). k^2 is reduced mod 2n first so the
    // angle stays small and accurate for large k.
    this.chirpRe = new Float64Array(n);
    this.chirpIm = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const angle = (Math.PI * ((k * k) % (2 * n))) / n;
      this.chirpRe[k] = Math.cos(angle);
      this.chirpIm[k] = -Math.sin(angle);
    }
    this.filterRe = new Float64Array(m);
    this.filterIm = new Float64Array(m);
    for (let k = 0; k < n; k++) {
      this.filterRe[k] = this.chirpRe[k];
      this.filterIm[k] = -this.chirpIm[k];
      if (k > 0) {
        this.filterRe[m - k] = this.chirpRe[k];
        this.filterIm[m - k] = -this.chirpIm[k];
      }
    }
    this.fft.transform(this.filterRe, this.filterIm, -1);
    this.workRe = new Float64Array(m);
    this.workIm = new Float64Array(m);
  }

  // Forward DFT of (inRe, inIm) into (outRe, outIm). Output may alias input.
  forward(inRe, inIm, outRe, outIm) {
    const { n, m, chirpRe, chirpIm, filterRe, filterIm, workRe, workIm } = this;
    for (let k = 0; k < n; k++) {
      workRe[k] = inRe[k] * chirpRe[k] - inIm[k] * chirpIm[k];
      workIm[k] = inRe[k] * chirpIm[k] + inIm[k] * chirpRe[k];
    }
    workRe.fill(0, n);
    workIm.fill(0, n);
    this.fft.transform(workRe, workIm, -1);
    for (let k = 0; k < m; k++) {
      const r = workRe[k] * filterRe[k] - workIm[k] * filterIm[k];
      workIm[k] = workRe[k] * filterIm[k] + workIm[k] * filterRe[k];
      workRe[k] = r;
    }
    this.fft.transform(workRe, workIm, 1);
    for (let k = 0; k < n; k++) {
      const r = workRe[k] / m;
      const i = workIm[k] / m;
      outRe[k] = r * chirpRe[k] - i * chirpIm[k];
      outIm[k] = r * chirpIm[k] + i * chirpRe[k];
    }
  }
}

// One analysed recording: every partial's amplitude and phase, plus the
// machinery to rebuild the signal from any subset of partials.
//
//   signal[t] = sum over k of amplitude[k] * cos(2*pi*k*t/N + phase[k])
//
// for k = 0 .. N/2. With N samples spanning one second, k is in Hz.
export class Analysis {
  constructor(signal) {
    const n = signal.length;
    this.length = n;
    this.partialCount = Math.floor(n / 2) + 1;
    this.transformer = new Bluestein(n);
    this.specRe = new Float64Array(n);
    this.specIm = new Float64Array(n);
    this.bufRe = new Float64Array(n);
    this.bufIm = new Float64Array(n);

    this.bufRe.set(signal);
    this.transformer.forward(this.bufRe, this.bufIm, this.specRe, this.specIm);

    this.amplitude = new Float64Array(this.partialCount);
    this.phase = new Float64Array(this.partialCount);
    this.energy = new Float64Array(this.partialCount);
    let totalEnergy = 0;
    for (let k = 0; k < this.partialCount; k++) {
      const magnitude = Math.hypot(this.specRe[k], this.specIm[k]);
      // DC and (for even N) Nyquist have no mirror-image bin to pair with.
      const unpaired = k === 0 || 2 * k === n;
      this.amplitude[k] = (unpaired ? 1 : 2) * magnitude / n;
      this.phase[k] = Math.atan2(this.specIm[k], this.specRe[k]);
      // Mean-square contribution of this partial to the signal.
      const meanSquare = unpaired
        ? this.amplitude[k] * this.amplitude[k]
        : (this.amplitude[k] * this.amplitude[k]) / 2;
      this.energy[k] = meanSquare;
      totalEnergy += meanSquare;
    }
    this.totalEnergy = totalEnergy;

    // Partials ordered loudest first.
    this.ranked = new Uint32Array(this.partialCount);
    for (let k = 0; k < this.partialCount; k++) this.ranked[k] = k;
    this.ranked.sort((a, b) => this.amplitude[b] - this.amplitude[a]);
  }

  // Rebuild the signal from the partials whose entry in `enabled` is non-zero.
  // Writes into `out` (length N).
  reconstruct(enabled, out) {
    const { length: n, partialCount, specRe, specIm, bufRe, bufIm } = this;
    // inverse(X) = conj(forward(conj(X))) / N
    for (let k = 0; k < partialCount; k++) {
      const on = enabled[k] !== 0;
      const re = on ? specRe[k] : 0;
      const im = on ? -specIm[k] : 0;
      bufRe[k] = re;
      bufIm[k] = im;
      const mirror = n - k;
      if (k !== 0 && mirror !== k) {
        bufRe[mirror] = on ? specRe[mirror] : 0;
        bufIm[mirror] = on ? -specIm[mirror] : 0;
      }
    }
    this.transformer.forward(bufRe, bufIm, bufRe, bufIm);
    for (let t = 0; t < n; t++) out[t] = bufRe[t] / n;
  }

  // Sample of a single partial at time index t (may be fractional).
  partialValue(k, t) {
    return this.amplitude[k] * Math.cos((TWO_PI * k * t) / this.length + this.phase[k]);
  }

  enabledEnergy(enabled) {
    let sum = 0;
    for (let k = 0; k < this.partialCount; k++) {
      if (enabled[k] !== 0) sum += this.energy[k];
    }
    return sum;
  }
}

export function countEnabled(enabled) {
  let count = 0;
  for (let k = 0; k < enabled.length; k++) {
    if (enabled[k] !== 0) count++;
  }
  return count;
}

// Enable only the `count` loudest partials.
export function enableLoudest(analysis, enabled, count) {
  enabled.fill(0);
  const limit = Math.min(count, analysis.partialCount);
  for (let i = 0; i < limit; i++) enabled[analysis.ranked[i]] = 1;
}

export function noteName(frequencyHz) {
  if (frequencyHz <= 0) return '';
  const midi = Math.round(
    A4_MIDI + SEMITONES_PER_OCTAVE * Math.log2(frequencyHz / A4_HZ),
  );
  const octave = Math.floor(midi / SEMITONES_PER_OCTAVE) + MIDI_OCTAVE_OFFSET;
  const name = NOTE_NAMES[((midi % SEMITONES_PER_OCTAVE) + SEMITONES_PER_OCTAVE) % SEMITONES_PER_OCTAVE];
  return `${name}${octave}`;
}

// Spectrum of one short slice of a signal: the "graphic equaliser" view.
// A Hann window fades the slice in and out so its cut ends do not show up
// as false frequencies. Amplitudes are scaled so a steady sine wave of
// amplitude A reads as A, the same as in the whole-signal Analysis.
const HANN_MEAN = 0.5;

export class ShortTimeSpectrum {
  constructor(size) {
    this.size = size;
    this.binCount = size / 2 + 1;
    this.fft = new Radix2(size);
    this.window = new Float64Array(size);
    this.windowSum = 0;
    for (let n = 0; n < size; n++) {
      this.window[n] = HANN_MEAN - HANN_MEAN * Math.cos((TWO_PI * n) / size);
      this.windowSum += this.window[n];
    }
    this.re = new Float64Array(size);
    this.im = new Float64Array(size);
  }

  // Writes binCount amplitudes into out[outOffset..] for the slice centred
  // on sample index `centre`. Samples outside the signal count as silence.
  analyse(signal, centre, out, outOffset) {
    const { size, window, re, im, binCount, windowSum } = this;
    const start = centre - size / 2;
    for (let n = 0; n < size; n++) {
      const i = start + n;
      re[n] = i >= 0 && i < signal.length ? signal[i] * window[n] : 0;
      im[n] = 0;
    }
    this.fft.transform(re, im, -1);
    for (let k = 0; k < binCount; k++) {
      out[outOffset + k] = (2 * Math.hypot(re[k], im[k])) / windowSum;
    }
  }
}

// ---- Demo signals, for use without a microphone --------------------------

const DEMO_PEAK = 0.6;
const SQUARE_HZ = 220;
const CHORD_HZ = [262, 330, 392];
const CHORD_HARMONICS = 6;
const CHORD_DECAY_PER_SECOND = 4;
const CHORD_HARMONIC_DECAY_SCALE = 0.5;

function normalise(signal, peak) {
  let max = 0;
  for (let t = 0; t < signal.length; t++) max = Math.max(max, Math.abs(signal[t]));
  if (max === 0) return signal;
  for (let t = 0; t < signal.length; t++) signal[t] *= peak / max;
  return signal;
}

// An ideal square wave: the textbook case, built from odd harmonics only.
export function demoSquare(sampleRate) {
  const out = new Float32Array(sampleRate);
  for (let t = 0; t < out.length; t++) {
    const cyclePosition = ((t * SQUARE_HZ) / sampleRate) % 1;
    out[t] = cyclePosition < 0.5 ? DEMO_PEAK : -DEMO_PEAK;
  }
  return out;
}

// A plucked C major chord: harmonics that die away, higher ones faster.
export function demoChord(sampleRate) {
  const out = new Float32Array(sampleRate);
  for (let t = 0; t < out.length; t++) {
    const seconds = t / sampleRate;
    let sample = 0;
    for (const fundamental of CHORD_HZ) {
      for (let h = 1; h <= CHORD_HARMONICS; h++) {
        const decay = Math.exp(
          -CHORD_DECAY_PER_SECOND * (1 + CHORD_HARMONIC_DECAY_SCALE * (h - 1)) * seconds,
        );
        sample += (decay / h) * Math.sin(TWO_PI * fundamental * h * seconds);
      }
    }
    out[t] = sample;
  }
  return normalise(out, DEMO_PEAK);
}
