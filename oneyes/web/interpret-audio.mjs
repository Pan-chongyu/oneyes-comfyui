export function waveFile(samples) {
    // Pad very short utterances with silence without waiting for another capture or reusing old samples.
    const frames = samples.length && Math.max(16000, samples.length);
    const buffer = new ArrayBuffer(44 + frames * 2);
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
    view.setUint32(40, frames * 2, true);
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

// Start recognition immediately, but deliver both failures and transcripts in capture order.
export function speechQueue(post, signal, receive, fail) {
    let tail = Promise.resolve();
    let rejected = false;
    return samples => {
        if (signal.aborted) return tail;
        const speech = post('listen', samples).catch(error => ({ error }));
        tail = tail.then(async () => {
            const { text, error } = await speech;
            if (signal.aborted) return;
            if (!error) {
                rejected = false;
                return receive(text);
            }
            if (error.code === 'speech_empty') {
                rejected = false;
                return receive('', '未听清，已跳过本段 · 正在监听');
            }
            if (error.code !== 'speech_rejected') return fail(error);
            if (rejected) return fail(new Error('语音识别连续失败，请检查麦克风和音频分组后重新开始'));
            rejected = true;
            receive('', '本段识别失败，已跳过 · 正在监听');
        });
        return tail;
    };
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
