class GeminiLiveMicrophoneProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.phase = 0;
    this.sampleSum = 0;
    this.sampleCount = 0;
    this.samples = new Int16Array(1024);
    this.offset = 0;
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    for (const channel of outputs[0] || []) channel.fill(0);
    if (!input) return true;

    for (let index = 0; index < input.length; index += 1) {
      this.sampleSum += input[index];
      this.sampleCount += 1;
      this.phase += this.targetRate;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      const sample = Math.max(-1, Math.min(1, this.sampleSum / this.sampleCount));
      this.sampleSum = 0;
      this.sampleCount = 0;
      this.samples[this.offset++] = Math.round(sample < 0 ? sample * 32768 : sample * 32767);
      if (this.offset === this.samples.length) {
        this.port.postMessage(this.samples.buffer, [this.samples.buffer]);
        this.samples = new Int16Array(1024);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("gemini-live-microphone", GeminiLiveMicrophoneProcessor);
