// In the 16 kHz capture context, keep 200 ms before speech to preserve leading consonants.
class SpeechProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.live = options?.processorOptions?.realtime;
        this.continuing = false;
        this.sent = 0;
        this.buffer = new Float32Array(6 * sampleRate);
        this.length = this.voiced = this.silent = this.meter = 0;
        this.threshold = 0.014;
        this.port.onmessage = ({ data }) => { this.threshold = data; };
    }

    process(inputs) {
        const frame = inputs[0]?.[0];
        if (!frame) return true;
        let energy = 0;
        for (const value of frame) energy += value * value;
        const level = Math.sqrt(energy / frame.length);
        this.meter += frame.length;
        if (this.meter >= sampleRate / 15) {
            this.port.postMessage(level);
            this.meter = 0;
        }
        if (level > this.threshold) {
            this.voiced += frame.length;
            this.silent = 0;
        } else {
            this.silent += frame.length;
        }
        if (!this.voiced && this.length >= sampleRate * 0.2) {
            this.buffer.copyWithin(0, frame.length, this.length);
            this.length -= frame.length;
        }
        this.buffer.set(frame, this.length);
        this.length += frame.length;
        // A forced cut can leave a final syllable shorter than the noise gate.
        const speech = this.voiced >= sampleRate * 0.1 || (this.continuing && this.voiced > 0);
        if (this.live) {
            const paused = this.silent >= sampleRate * 0.20;
            const boundary = this.voiced && (paused || this.length >= sampleRate * 1.6);
            if (speech) {
                // Send the pre-roll once. After onset, deliver 80 ms packets without waiting for a pause.
                const chunk = Math.round(sampleRate * 0.08);
                while (this.length - this.sent >= chunk || (boundary && this.length > this.sent)) {
                    const count = Math.min(chunk, this.length - this.sent);
                    const pcm = new Int16Array(count);
                    for (let i = 0; i < count; i++) {
                        pcm[i] = Math.max(-32768, Math.min(32767, this.buffer[this.sent + i] * 32768));
                    }
                    this.sent += count;
                    this.port.postMessage(pcm.buffer, [pcm.buffer]);
                }
                if (boundary) this.port.postMessage('commit');
            }
            if (paused) this.continuing = false;
            if (boundary) {
                this.continuing = speech && !paused;
                this.sent = this.length = this.voiced = this.silent = 0;
            }
            return true;
        }
        const paused = this.silent >= sampleRate * 0.42;
        if (paused) this.continuing = false;
        if (this.length + frame.length > this.buffer.length || (this.voiced && paused)) {
            if (speech) {
                const samples = this.buffer.slice(0, this.length);
                this.port.postMessage(samples, [samples.buffer]);
            }
            this.continuing = speech && !paused;
            this.length = this.voiced = this.silent = 0;
        }
        return true;
    }
}

registerProcessor('oneyes-speech', SpeechProcessor);
