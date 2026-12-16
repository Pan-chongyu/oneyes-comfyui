export function waveFile(samples) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const tag = (offset, text) => new Uint8Array(buffer, offset, 4).set(new TextEncoder().encode(text));
    tag(0, 'RIFF');
    view.setUint32(4, buffer.byteLength - 8, true);
    tag(8, 'WAVE');
    tag(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true);
    view.setUint32(28, 32000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    tag(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    samples.forEach((s, i) => view.setInt16(44 + 2 * i, Math.max(-32768, Math.min(32767, s * 32768)), true));
    return buffer;
}

export async function outputContext(deviceId) {
    const context = new AudioContext();
    try {
        if (deviceId) await context.setSinkId(deviceId);
        await context.resume();
        return context;
    } catch (error) {
        await context.close();
        throw error;
    }
}

// The next phrase can be translated while the previous one plays.
// Each destination has its own FIFO, so a slow device cannot stall another.
export function channel(context, language, post, caption, signal) {
    let tail = Promise.resolve();
    let next = 0;
    return text => {
        const prepare = async () => {
            signal.throwIfAborted();
            const translated = await post('translate', { text, language });
            signal.throwIfAborted();
            const bytes = await post('speak', translated);
            signal.throwIfAborted();
            return { text: translated.text, buffer: await context.decodeAudioData(bytes) };
        };
        const ready = prepare().catch(error => ({ error }));
        tail = tail.then(async () => {
            const result = await ready;
            if (signal.aborted) return;
            if (result.error) throw result.error;
            const source = context.createBufferSource();
            source.buffer = result.buffer;
            source.connect(context.destination);
            next = Math.max(next, context.currentTime);
            source.start(next);
            next += result.buffer.duration;
            caption(result.text);
        }).catch(error => { if (!signal.aborted) caption('本句未播放 · ' + error.message); });
        return tail;
    };
}
