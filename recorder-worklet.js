// Captures a fixed number of mono samples from the microphone.
//
// The buffer is allocated once in the constructor. process() only copies
// samples into it. The single postMessage happens after the last sample has
// been written, when the processor is about to shut down.

const START_MESSAGE = 'start';

class OneSecondRecorder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.buffer = new Float32Array(options.processorOptions.sampleCount);
    this.written = 0;
    this.recording = false;
    this.finished = false;
    this.port.onmessage = (event) => {
      if (event.data === START_MESSAGE) this.recording = true;
    };
  }

  process(inputs) {
    if (this.finished) return false;
    if (!this.recording) return true;
    const input = inputs[0];
    if (input.length === 0) return true;
    const channel = input[0];
    const buffer = this.buffer;
    let written = this.written;
    const count = Math.min(channel.length, buffer.length - written);
    for (let i = 0; i < count; i++) buffer[written + i] = channel[i];
    written += count;
    this.written = written;
    if (written === buffer.length) {
      this.finished = true;
      this.port.postMessage(buffer, [buffer.buffer]);
      return false;
    }
    return true;
  }
}

registerProcessor('one-second-recorder', OneSecondRecorder);
