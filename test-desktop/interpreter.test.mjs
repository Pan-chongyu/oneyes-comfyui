import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { channel, waveFile } from '../oneyes/web/interpret-audio.mjs';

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
