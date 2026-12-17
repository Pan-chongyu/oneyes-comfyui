import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { channel, liveChannel, speechQueue, waveFile } from '../oneyes/web/interpret-audio.mjs';

test('live capture gates noise, preserves pre-roll, delivers before the first pause and never repeats samples', async () => {
    let Processor;
    const events = [];
    vm.runInNewContext(await readFile('oneyes/web/speech-processor.mjs', 'utf8'), {
        sampleRate: 16000, registerProcessor: (_, value) => { Processor = value; },
        AudioWorkletProcessor: class { port = { postMessage: value => { if (typeof value !== 'number') events.push(value); } }; },
    });
    const capture = new Processor({ processorOptions: { realtime: true } });
    const feed = (frames, amplitude) => {
        for (let i = 0; i < frames; i++) capture.process([[new Float32Array(128).fill(amplitude)]]);
    };
    feed(1000, 0);
    feed(4, 0.8);
    feed(100, 0);
    assert.deepEqual(events, []);
    feed(16, 0.25);
    assert.ok(events.length && events.every(e => e.byteLength <= 6400));
    feed(400, 0.25);
    assert.equal(events.filter(e => e === 'commit').length, 2);
    feed(30, 0);
    assert.equal(events.at(-1), 'commit');
    assert.equal(events.filter(e => e === 'commit').length, 3);
    const samples = events.filter(e => e !== 'commit').flatMap(e => [...new Int16Array(e)]);
    assert.equal(samples.indexOf(8192), 3200);
    assert.equal(samples.filter(v => v === 8192).length, 416 * 128);
});

test('a short ending across the duration boundary is preserved without opening the gate for isolated noise', async () => {
    let Processor;
    const events = [];
    vm.runInNewContext(await readFile('oneyes/web/speech-processor.mjs', 'utf8'), {
        sampleRate: 16000, registerProcessor: (_, value) => { Processor = value; },
        AudioWorkletProcessor: class { port = { postMessage: value => { if (typeof value !== 'number') events.push(value); } }; },
    });
    for (const realtime of [true, false]) {
        for (const extra of [0, 1, 8, 12, 13]) {
            events.length = 0;
            const processor = new Processor({ processorOptions: { realtime } });
            const feed = (count, value) => {
                for (let i = 0; i < count; i++) processor.process([[new Float32Array(128).fill(value)]]);
            };
            const frames = (realtime ? 200 : 750) + extra;
            feed(frames, 0.25);
            feed(90, 0);
            feed(4, 0.5);
            feed(90, 0);
            const audio = events.filter(event => event !== 'commit');
            const samples = audio.flatMap(event => [...(realtime ? new Int16Array(event) : event)]);
            assert.equal(samples.filter(x => x !== 0).length, frames * 128);
            assert.equal(realtime ? events.length - audio.length : audio.length, extra ? 2 : 1);
            if (realtime) assert.ok(audio.every(packet => packet.byteLength <= 6400));
        }
    }
});

test('two live destinations play PCM on arrival without waiting for turn completion or the other output', async t => {
    const open = [], played = [], captions = [], errors = [], notices = [];
    const previous = Object.getOwnPropertyDescriptors(globalThis);
    t.after(() => {
        for (const name of ['location', 'WebSocket']) {
            if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
            else delete globalThis[name];
        }
    });
    globalThis.location = { origin: 'http://127.0.0.1:8000' };
    globalThis.WebSocket = class {
        static OPEN = 1;
        readyState = 1;
        sent = [];
        constructor(url) { this.url = url.href; open.push(this); }
        send(data) { this.sent.push(data); }
        close() { this.readyState = 3; }
        event(data) { this.onmessage({ data: data instanceof ArrayBuffer ? data : JSON.stringify(data) }); }
    };
    const controller = new AbortController();
    const create = language => liveChannel({
        language, signal: controller.signal, session: 'ephemeral',
        notice: value => notices.push([language, value]),
        fail: error => errors.push(error), caption: text => captions.push([language, text]), source() {},
        context: {
            currentTime: 5, destination: language,
            createBuffer(_, length, rate) {
                const samples = new Float32Array(length);
                return { duration: length / rate, getChannelData: () => samples, samples };
            },
            createBufferSource() {
                return { connect(id) { this.id = id; }, start(when) { played.push([this.id, when, this.buffer.samples[0]]); } };
            },
        },
    });
    const ready = Promise.all([create('日语'), create('英语')]);
    for (const socket of open) {
        assert.equal(socket.url, 'ws://127.0.0.1:8000/api/oneyes/interpreter/realtime');
        socket.onopen();
        assert.equal(JSON.parse(socket.sent[0]).session, 'ephemeral');
        socket.event({ type: 'ready' });
    }
    const sends = await ready;
    const audio = new Int16Array(2400).fill(16384).buffer;
    sends.forEach(send => send(audio));
    open[1].event({ type: 'translation', delta: 'Good' });
    open[1].event(audio);
    open[1].event({ type: 'translation', delta: ' morning' });
    open[1].event(audio);
    assert.deepEqual(captions.at(-1), ['英语', 'Good morning']);
    assert.equal(played.length, 2);
    assert.ok(Math.abs(played[1][1] - played[0][1] - 0.1) < 1e-6);
    open[0].event(new Int16Array([-8192]).buffer);
    assert.deepEqual(played.map(([id, , value]) => [id, value]), [['英语', 0.5], ['英语', 0.5], ['日语', -0.25]]);
    open[1].event({ type: 'recovering' });
    assert.match(notices.at(-1)[1], /正在恢复/);
    open[1].event({ type: 'resumed' });
    assert.match(notices.at(-1)[1], /已恢复/);
    open[1].event({ type: 'translation', delta: 'Next' });
    assert.deepEqual(captions.at(-1), ['英语', 'Next']);
    assert.deepEqual(notices.at(-1), ['英语', '']);
    open[1].event({ type: 'done' });
    open[1].event({ type: 'done' });
    assert.match(notices.at(-1)[1], /未收到译音/);
    open[1].event(audio);
    assert.deepEqual(notices.at(-1), ['英语', '']);
    controller.abort();
    open[1].event(audio);
    sends.forEach(send => send('commit'));
    assert.equal(played.length, 4);
    assert.ok(open.every(socket => socket.readyState === 3 && socket.sent.length === 2));
    assert.deepEqual(errors, []);
});

test('silence never triggers a request and speech includes pre-roll and correct PCM header', async () => {
    let Processor;
    const messages = [];
    vm.runInNewContext(await readFile('oneyes/web/speech-processor.mjs', 'utf8'), {
        sampleRate: 16000, registerProcessor: (_, value) => { Processor = value; },
        AudioWorkletProcessor: class { port = { postMessage: value => { if (typeof value !== 'number') messages.push(value); } }; },
    });
    const capture = new Processor();
    const feed = (frames, amplitude) => {
        for (let i = 0; i < frames; i++) capture.process([[new Float32Array(128).fill(amplitude)]]);
    };
    feed(1000, 0.001);
    assert.equal(messages.length, 0);
    feed(65, 0.3);
    feed(60, 0);
    assert.equal(messages.length, 1);
    const audio = new DataView(waveFile(messages[0]));
    assert.equal(audio.getUint32(24, true), 16000);
    assert.equal(audio.getUint32(40, true), audio.byteLength - 44);
    assert.ok(audio.getInt16(44, true) < 100);
    assert.ok(audio.getInt16(44 + 8000, true) > 9000);
    feed(800, 0.25);
    assert.equal(messages.length, 2);
});

test('short speech gets a valid one-second WAV with zero padding and no audio from previous clips', () => {
    const full = waveFile(new Float32Array(24000).fill(1));
    assert.equal(full.byteLength, 44 + 48000);
    const audio = new DataView(waveFile(new Float32Array(8704).fill(-0.5)));
    assert.equal(audio.getUint32(4, true), audio.byteLength - 8);
    assert.equal(audio.getUint32(40, true), 32000);
    assert.equal(audio.getInt16(44 + 8703 * 2, true), -16384);
    assert.ok(new Uint8Array(audio.buffer, 44 + 8704 * 2).every(byte => byte === 0));
    assert.equal(waveFile(new Float32Array()).byteLength, 44);
});

test('one rejected segment does not cancel a pending translation or reorder later audio', async () => {
    const controller = new AbortController();
    const first = Promise.withResolvers(), translation = Promise.withResolvers();
    const played = [], notices = [], pending = [], submitted = [];
    const context = {
        currentTime: 0, decodeAudioData: async text => ({ text, duration: 1 }),
        createBufferSource: () => ({ connect() {}, start() { played.push(this.buffer.text); } }),
    };
    const send = channel(context, '日语', async (action, { text }) => {
        if (action === 'speak') return text;
        if (text === 'A') await translation.promise;
        return { text: '訳' + text };
    }, () => {}, controller.signal);
    const listen = speechQueue(async (_, sample) => {
        submitted.push(sample);
        if (sample === 1) return first.promise;
        if (sample === 2) throw Object.assign(new Error('400'), { code: 'speech_rejected' });
        return { text: 'C' };
    }, controller.signal, (text, notice) => {
        if (text) pending.push(send(text));
        else notices.push(notice);
    }, assert.fail);
    const requests = [listen(1), listen(2), listen(3)];
    first.resolve({ text: 'A' });
    await Promise.all(requests);
    assert.deepEqual(played, []);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /跳过/);
    translation.resolve();
    await Promise.all(pending);
    assert.deepEqual(played, ['訳A', '訳C']);
    assert.deepEqual(submitted, [1, 2, 3]);
});

test('empty speech is harmless, repeated unknown rejections stop, and aborted results never play', async () => {
    const controller = new AbortController(), failures = [], results = [];
    const listen = speechQueue(async (_, sample) => {
        if (sample === 'ok') return { text: sample };
        throw Object.assign(new Error(), { code: sample });
    }, controller.signal, text => results.push(text), error => {
        failures.push(error.message);
        controller.abort();
    });
    await listen('speech_empty');
    await listen('speech_empty');
    await listen('speech_rejected');
    await listen('ok');
    await listen('speech_rejected');
    assert.deepEqual(failures, []);
    await Promise.all([listen('speech_rejected'), listen('ok')]);
    assert.deepEqual(results, ['', '', '', 'ok', '']);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /连续失败/);
});

test('session and device errors stop on the first occurrence', async () => {
    for (const status of [400, 401, 402, 403, 409, 429, 502]) {
        const error = Object.assign(new Error('stop'), { status });
        const failures = [];
        const listen = speechQueue(async () => { throw error; }, new AbortController().signal, assert.fail, err => failures.push(err));
        await listen(1);
        assert.deepEqual(failures, [error]);
    }
});

test('an independent destination can play while the first waits, each plays in speech order, stop cancels pending TTS', async () => {
    const starts = [];
    const device = destination => ({
        currentTime: 1, destination, decodeAudioData: async text => ({ text, duration: 2 }),
        createBufferSource() {
            return { connect(id) { this.id = id; }, start(time) { starts.push([this.id, this.buffer.text, time]); } };
        },
    });
    const slow = Promise.withResolvers();
    const controller = new AbortController();
    const post = async (action, { language, text }) => {
        if (action === 'speak') return text;
        if (language === '日语' && text === 'A') await slow.promise;
        return { text: language + text };
    };
    const send = (name, lang) => channel(device(name), lang, post, () => {}, controller.signal);
    const jp = send('headphones', '日语'), en = send('cable', '英语');
    const pending = [jp('A'), jp('B')];
    await en('A');
    assert.deepEqual(starts, [['cable', '英语A', 1]]);
    slow.resolve();
    await Promise.all(pending);
    assert.deepEqual(starts.slice(1), [['headphones', '日语A', 1], ['headphones', '日语B', 3]]);
    const last = jp('C');
    controller.abort();
    await last;
    assert.equal(starts.length, 3);
});
