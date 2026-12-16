// In the 16 kHz capture context, keep 200 ms before speech to preserve leading consonants.
class SpeechProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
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
        if (this.length + frame.length > this.buffer.length || (this.voiced && this.silent >= sampleRate * 0.42)) {
            if (this.voiced >= sampleRate * 0.1) {
                const speech = this.buffer.slice(0, this.length);
                this.port.postMessage(speech, [speech.buffer]);
            }
            this.length = this.voiced = this.silent = 0;
        }
        return true;
    }
}

registerProcessor('oneyes-speech', SpeechProcessor);
