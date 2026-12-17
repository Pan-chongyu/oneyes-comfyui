import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { channel, speechQueue, waveFile } from '../oneyes/web/interpret-audio.mjs';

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
