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

// The server forwards signed 16-bit mono PCM as it arrives, without a WAV header.
function pcmPlayer(context) {
    let next = 0;
    return bytes => {
        const pcm = new Int16Array(bytes);
        const buffer = context.createBuffer(1, pcm.length, 24000);
        const samples = buffer.getChannelData(0);
        for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        if (next <= context.currentTime) next = context.currentTime + 0.04;
        source.start(next);
        next += buffer.duration;
    };
}

export function liveChannel({ context, language, session, signal, caption, source, fail, notice = () => {} }) {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const url = new URL('/api/oneyes/interpreter/realtime', location.origin);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const socket = new WebSocket(url);
        socket.binaryType = 'arraybuffer';
        const play = pcmPlayer(context);
        let ready = false, ended = false, transcript = '', received = false;
        const outputStarted = () => {
            if (!received) notice('');
            received = true;
        };
        const stop = message => {
            if (ended || signal.aborted) return;
            ended = true;
            socket.close();
            const error = new Error(language + ' · ' + message);
            if (ready) fail(error);
            else reject(error);
        };
        signal.addEventListener('abort', () => {
            socket.close();
            reject(signal.reason);
        }, { once: true });
        socket.onopen = () => {
            if (!signal.aborted && !ended) socket.send(JSON.stringify({ session, language }));
        };
        socket.onerror = socket.onclose = () => stop('实时连接中断，请重新开始或切换分句翻译');
        socket.onmessage = ({ data }) => {
            if (ended || signal.aborted) return;
            try {
                if (data instanceof ArrayBuffer) {
                    if (ready) {
                        play(data);
                        outputStarted();
                    }
                    return;
                }
                const event = JSON.parse(data);
                if (event.type === 'error') return stop(event.message);
                if (event.type === 'recovering' || event.type === 'resumed') {
                    transcript = '';
                    received = false;
                    notice(event.type === 'recovering' ? '正在恢复实时连接…' : '连接已恢复，继续监听');
                    return;
                }
                if (event.type === 'ready' && !ready) {
                    ready = true;
                    resolve(packet => {
                        if (signal.aborted || ended) return;
                        if (socket.readyState !== WebSocket.OPEN) return stop('实时连接已关闭，请重新开始');
                        socket.send(packet);
                    });
                }
                if (event.type === 'source' && event.text) source(event.text);
                if (event.type === 'translation') {
                    transcript = event.text || transcript + event.delta;
                    outputStarted();
                    caption(transcript);
                }
                if (event.type === 'done') {
                    if (!received) notice('本段未收到译音，已继续监听');
                    transcript = '';
                    received = false;
                }
            } catch {
                stop('译音播放异常，请检查声卡并重新开始');
            }
        };
    });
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
