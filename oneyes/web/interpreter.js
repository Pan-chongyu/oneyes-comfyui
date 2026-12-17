import { channel, liveChannel, outputContext, speechQueue, waveFile } from './interpret-audio.mjs';

let current;
const deviceSelections = new WeakMap();

export async function openInterpreter(node, dialog, request, api) {
    if (current?.open) return current.focus();
    const panel = current = dialog('麦克风多语同传');
    panel.classList.add('oy-live');
    const model = node.widgets.find(w => w.name === 'model').value;
    const targets = node.widgets.find(w => w.name === 'languages');
    const sourceWidget = node.widgets.find(w => w.name === 'source_language');
    const selected = deviceSelections.get(node) ?? { mic: '', outputs: new Map() };
    deviceSelections.set(node, selected);
    const body = document.createElement('div');
    panel.append(body);
    body.innerHTML = `<style>
        .oy-live.oneyes-dialog{width:min(660px,94vw);max-height:88vh;overflow:auto;font-size:13px}
        .oy-live section{display:flex;align-items:center;gap:8px;margin:10px 0}
        .oy-live select,.oy-live button{background:var(--comfy-input-bg,#34343a);color:inherit;padding:8px 10px;border:1px solid #8884;border-radius:7px;max-width:100%;min-width:0}
        .oy-live button:hover:not(:disabled){border-color:#479dea}
        .oy-live button:disabled{opacity:.55;cursor:default}
        .oy-live select:last-of-type,.oy-live strong,.oy-live meter{flex:1;min-width:0}
        .oy-live article{border-top:1px solid #8883;padding:4px 0}
        .oy-live output{display:block;overflow-wrap:anywhere;line-height:1.6;user-select:text}
        .oy-live small{display:block;opacity:.76;font-size:12px;line-height:1.6;overflow-wrap:anywhere}
        .oy-live [data-start]{background:#1476d4;color:white;font-weight:600;padding:10px 22px}
        .oy-live [data-start].running{background:#b73d46}
        .oy-live .notice{color:var(--error-text,#ef995c)}
        .oy-live footer{border-top:1px solid #8883;margin-top:14px;padding-top:6px}
        .oy-live input[type=range]{width:110px;margin:0;padding:0}
        .oy-live .language-settings{flex-wrap:wrap}
        .oy-live .language-settings label{display:flex;align-items:center;gap:8px;white-space:nowrap;margin:0}
        .oy-live .language-settings small{margin-left:auto}
        @media(max-width:530px){.oy-live section{flex-wrap:wrap}.oy-live article select:last-of-type{flex-basis:100%;order:3}}
    </style>
    <section class="language-settings"><select aria-label="同传模式" data-mode>
        <option value="realtime">实时同传</option><option value="sentence">分句翻译</option>
    </select>
    <label>输入语言<select data-source-language aria-label="输入语言"><option>自动识别</option></select></label>
    <small data-model></small></section>
    <section><select aria-label="麦克风" data-input><option value="">系统默认麦克风</option></select>
    <button data-refresh>授权并刷新设备</button></section>
    <section>输入电平 <meter min="0" max="1" value="0"></meter> 拾音门限
    <input type="range" aria-label="拾音门限" min="2" max="80" value="14"></section>
    <output data-source></output>
    <section><strong>译音输出</strong><button data-add>＋ 添加语言</button></section>
    <div data-rows></div>
    <small data-warning class="notice"></small>
    <footer><small data-key-info></small><small data-billing></small>
    <button data-settings hidden>登录或管理 Key</button>
    <section><strong role="status">正在读取语言…</strong><button data-start disabled>开始同传</button></section></footer>`;
    const find = selector => body.querySelector(selector);
    const mic = find('[data-input]'), refresh = find('[data-refresh]'), add = find('[data-add]');
    const status = find('[role=status]'), start = find('[data-start]'), rows = find('[data-rows]');
    const meter = find('meter'), threshold = find('input'), devices = navigator.mediaDevices;
    const desktop = window.oneYesDesktop, settings = find('[data-settings]');
    const mode = find('[data-mode]');
    if (node.properties?.interpreterMode === 'sentence') mode.value = 'sentence';
    const sourceLanguage = find('[data-source-language]');
    settings.onclick = () => { panel.close(); desktop.openSettings('account'); };
    const rowsList = () => [...rows.children];
    const output = row => row.querySelector('[data-output]');
    const language = row => row.querySelector('[data-language]').value;
    let supported, hardware = [], active, processor, refreshing = false, deviceRequest;
    const lifetime = new AbortController();
    const problem = error => ({
        NotAllowedError: '请在系统隐私设置中允许麦克风和音频设备访问',
        NotFoundError: '未找到选定的音频设备，请刷新并重新选择',
        NotReadableError: '设备无法打开，请检查是否被独占',
        OverconstrainedError: '设备已断开，请重新选择',
    })[error.name] || error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');

    const unavailable = select => !select.selectedOptions[0] || select.selectedOptions[0].disabled;

    function saveTargets() {
        const list = rowsList();
        const names = list.map(language);
        if (new Set(names).size !== names.length) return;
        for (const row of list) selected.outputs.set(language(row), output(row).value);
        const value = names.join(',');
        if (targets.value === value) return;
        targets.value = value;
        targets.callback?.(targets.value);
        node.graph?.change();
    }

    function nextLanguage() {
        const used = new Set(rowsList().map(language));
        const available = supported.filter(name => !used.has(name));
        return available.find(name => name !== sourceLanguage.value) ?? available[0];
    }

    function update() {
        const list = rowsList();
        const live = mode.value === 'realtime';
        const needed = live ? 'Grok 音频 Key' : '文字和 Grok 音频 Key';
        find('[data-model]').textContent = live ? 'Grok Voice' : model;
        find('[data-key-info]').textContent = desktop ? '开始时自动匹配' + needed + '，缺少时在已登录账号中创建。' : '请在 OneYes 设置中配置' + needed + '。';
        find('[data-billing]').textContent = live
            ? '开始后向 OneYes 实时发送语音，' + list.length + ' 路按语言分别计费。建议佩戴耳机，用完请停止。'
            : '开始后将语音分句发送至 OneYes，识别、翻译与合成按用量计费。建议佩戴耳机。';
        const names = list.map(language);
        const duplicate = new Set(names).size !== names.length;
        const mixed = new Set(list.map(row => output(row).value)).size !== list.length;
        const disconnected = unavailable(mic) || list.some(row => unavailable(output(row)));
        const warnings = [];
        if (disconnected) warnings.push('设备已断开，请重新连接或选择其他设备');
        if (!list.length) warnings.push('请添加目标语言');
        if (duplicate) warnings.push('请为每路选择不同的语言');
        if (names.includes(sourceLanguage.value)) warnings.push('输入和部分输出语言相同，该路也会计费');
        if (mixed) warnings.push('多路译音使用同一声卡会混音，请按需分配独立输出');
        find('[data-warning]').textContent = warnings.join('。');
        start.disabled = refreshing || !active && (!list.length || duplicate || disconnected);
        add.disabled = Boolean(active) || list.length >= supported.length;
        for (const element of body.querySelectorAll('select,article button,[data-refresh]')) element.disabled = Boolean(active);
        for (const row of list) row.querySelector('[data-test]').disabled = Boolean(active) || unavailable(output(row));
        refresh.disabled = refreshing || Boolean(active);
        start.classList.toggle('running', Boolean(active));
        start.textContent = active ? '停止同传' : '开始同传';
    }

    function populate(select, kind, previous = select.value) {
        select.replaceChildren(new Option(kind === 'audioinput' ? '系统默认麦克风' : '系统默认输出', ''));
        for (const d of hardware.filter(d => d.kind === kind && d.deviceId && d.deviceId !== 'default')) {
            select.add(new Option(d.label || '音频设备 ' + select.length, d.deviceId));
        }
        select.value = previous;
        if (select.selectedIndex < 0) {
            const missing = new Option('设备不可用，请重新选择', previous);
            missing.disabled = true;
            select.add(missing);
            missing.selected = true;
        }
    }

    function addRow(name) {
        const row = document.createElement('article');
        row.innerHTML = `<section><select aria-label="目标语言" data-language></select><select aria-label="输出声卡" data-output></select><button data-test>试听</button><button data-remove>移除</button></section><output></output><small data-voice-state class="notice" aria-live="polite"></small>`;
        const target = row.querySelector('[data-language]');
        for (const lang of supported) target.add(new Option(lang, lang));
        target.value = name;
        const sink = output(row);
        populate(sink, 'audiooutput', selected.outputs.get(name) ?? '');
        sink.onchange = saveTargets;
        target.onchange = () => {
            populate(sink, 'audiooutput', selected.outputs.get(language(row)) ?? sink.value);
            saveTargets();
        };
        row.querySelector('[data-remove]').onclick = () => { row.remove(); saveTargets(); update(); };
        row.querySelector('[data-test]').onclick = async () => {
            let ctx;
            try {
                if (unavailable(output(row))) throw new Error('请选择输出声卡');
                ctx = await outputContext(output(row).value);
                const tone = ctx.createOscillator(), gain = ctx.createGain();
                gain.gain.value = 0.06;
                gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.45);
                tone.connect(gain).connect(ctx.destination);
                tone.onended = () => ctx.close();
                tone.start();
                tone.stop(ctx.currentTime + 0.5);
            } catch (error) { status.textContent = problem(error); await ctx?.close(); }
        };
        rows.append(row);
    }

    function stop(message = '已停止采集和播放') {
        active?.abort();
        active = processor = null;
        for (const notice of rows.querySelectorAll('[data-voice-state]')) notice.textContent = '';
        meter.value = 0;
        status.textContent = message;
        if (supported) update();
    }

    async function listDevices() {
        const request = deviceRequest = {};
        let next;
        try {
            next = await devices.enumerateDevices();
        } catch (error) {
            if (request === deviceRequest && panel.open) throw error;
            return;
        }
        if (!panel.open || request !== deviceRequest) return;
        hardware = next;
        const missing = (id, kind) => id && !next.some(d => d.deviceId === id && d.kind === kind);
        if (active && (missing(mic.value, 'audioinput') || rowsList().some(row => missing(output(row).value, 'audiooutput')))) {
            stop('音频设备已断开，同传已停止');
        }
        populate(mic, 'audioinput');
        for (const row of rowsList()) populate(output(row), 'audiooutput');
        update();
    }

    panel.addEventListener('close', () => { lifetime.abort(); stop(); }, { once: true });
    window.addEventListener('pagehide', () => panel.close(), { signal: lifetime.signal });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && active) stop('窗口已隐藏，同传已停止');
    }, { signal: lifetime.signal });
    try {
        if (!devices?.getUserMedia || !AudioContext.prototype.setSinkId) throw new Error('请使用最新版 OneYes ComfyUI 桌面版选择独立声卡');
        supported = await request('interpreter');
        if (!panel.open) return;
        populate(mic, 'audioinput', selected.mic);
        mic.onchange = () => { selected.mic = mic.value; };
        mode.onchange = () => {
            node.properties.interpreterMode = mode.value;
            node.graph?.change();
        };
        for (const language of supported) sourceLanguage.add(new Option(language, language));
        if (supported.includes(sourceWidget?.value)) sourceLanguage.value = sourceWidget.value;
        sourceLanguage.onchange = () => {
            if (!sourceWidget || active || sourceWidget.value === sourceLanguage.value) return;
            sourceWidget.value = sourceLanguage.value;
            sourceWidget.callback?.(sourceWidget.value);
            node.graph?.change();
        };
        const names = targets.value.split(/[,，、]/).map(item => item.trim()).filter(Boolean);
        for (const name of new Set(names)) if (supported.includes(name)) addRow(name);
        update();
        status.textContent = names.some(name => !supported.includes(name)) ? '部分语言不支持，请在列表中重新选择' : '待启动';
        listDevices().catch(error => { status.textContent = problem(error); });
    } catch (error) { status.textContent = problem(error); return; }

    devices.addEventListener('devicechange', () => listDevices().catch(error => stop(problem(error))), { signal: lifetime.signal });
    add.onclick = () => { addRow(nextLanguage()); saveTargets(); update(); };
    body.onchange = update;
    threshold.oninput = () => processor?.port.postMessage(Number(threshold.value) / 1000);
    refresh.onclick = async () => {
        refreshing = true;
        status.textContent = '正在读取设备…';
        update();
        try {
            const stream = await devices.getUserMedia({ audio: true });
            stream.getTracks().forEach(track => track.stop());
            status.textContent = '设备已刷新，试听可检查输出';
            await listDevices();
        } catch (error) { status.textContent = problem(error); }
        finally { refreshing = false; update(); }
    };
    start.onclick = async () => {
        if (active) return stop();
        const controller = active = new AbortController();
        const { signal } = controller;
        const realtime = mode.value === 'realtime';
        let session;
        settings.hidden = true;
        const contexts = [];
        signal.onabort = () => {
            processor?.port.close();
            processor?.disconnect();
            for (const ctx of contexts) if (ctx.state !== 'closed') ctx.close();
        };
        const post = async (action, data) => {
            signal.throwIfAborted();
            const wav = action === 'listen';
            const options = { method: 'POST', signal, headers: { 'Content-Type': wav ? 'audio/wav' : 'application/json' },
                body: wav ? waveFile(data) : JSON.stringify({ ...data, model }) };
            if (session) options.headers['X-OneYes-Interpreter'] = session;
            try {
                if (action !== 'speak') return await request('interpreter/' + action, options);
                const response = await api.fetchApi('/oneyes/interpreter/speak', options);
                if (!response.ok) {
                    const detail = await response.json().catch(() => ({}));
                    throw Object.assign(new Error(detail.error || '语音合成失败'), { status: response.status });
                }
                return response.arrayBuffer();
            } catch (error) {
                if (session && !signal.aborted && [401, 402, 403, 409, 429].includes(error.status)) {
                    settings.hidden = !desktop || error.status === 429;
                    stop(problem(error));
                }
                throw error;
            }
        };
        update();
        status.textContent = '正在检查同传 Key…';
        try {
            const list = rowsList();
            const account = desktop && (await desktop.state()).account;
            signal.throwIfAborted();
            if (desktop?.onState) {
                const unsubscribe = desktop.onState(state => {
                    if (!signal.aborted && state.account?.user?.id !== account?.user?.id) stop('登录账号已变更，请重新开始同传');
                });
                signal.addEventListener('abort', unsubscribe, { once: true });
            }
            const options = { mode: mode.value, languages: list.map(language), source_language: sourceLanguage.value };
            let check = await post('check', { ...options, prepare: Boolean(desktop) });
            if (check.missing?.length && desktop) {
                if (!account?.connected) throw new Error('请先登录 OneYes，或复用客户端登录');
                status.textContent = '正在自动配置同传 Key…';
                signal.throwIfAborted();
                const request_id = crypto.randomUUID();
                const cancel = () => desktop.account('cancel-interpreter', { request_id }).catch(() => {});
                signal.addEventListener('abort', cancel, { once: true });
                try {
                    await desktop.account('interpreter-keys', { account_id: account.user.id, model, mode: options.mode, missing: check.missing, request_id });
                } finally {
                    signal.removeEventListener('abort', cancel);
                }
                check = await post('check', options);
            }
            signal.throwIfAborted();
            if (desktop && (await desktop.state()).account?.user?.id !== account?.user?.id) throw new Error('登录账号已变更，请重新开始同传');
            signal.throwIfAborted();
            if (!check.ready || (realtime || desktop) && !check.session) throw new Error('同传 Key 尚未就绪，请重新开始');
            session = check.session;
            status.textContent = '正在连接麦克风和声卡…';
            const outputs = [];
            for (const row of list) {
                const ctx = await outputContext(output(row).value);
                if (signal.aborted) return ctx.close();
                contexts.push(ctx);
                const caption = row.querySelector('output');
                caption.textContent = '';
                const notice = row.querySelector('[data-voice-state]');
                outputs.push({
                    context: ctx, language: language(row),
                    caption: value => { caption.textContent = value; },
                    notice: value => { notice.textContent = value; },
                });
            }
            const capture = new AudioContext({ sampleRate: 16000 });
            contexts.push(capture);
            await capture.audioWorklet.addModule(new URL('./speech-processor.mjs', import.meta.url));
            signal.throwIfAborted();
            const stream = await devices.getUserMedia({ audio: { ...(mic.value && { deviceId: { exact: mic.value } }),
                echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
            const release = () => stream.getTracks().forEach(track => track.stop());
            if (signal.aborted) return release();
            signal.addEventListener('abort', release, { once: true });
            const track = stream.getAudioTracks()[0];
            if (!track || track.readyState === 'ended') throw new Error('麦克风已断开');
            track.onended = () => { if (!signal.aborted) stop('麦克风已断开'); };
            find('[data-source]').textContent = '';
            const fail = error => { if (!signal.aborted) stop(problem(error)); };
            if (realtime) status.textContent = '正在连接 ' + list.length + ' 路实时语音…';
            const running = new Set(outputs);
            const listening = () => '正在监听 · ' + running.size + (realtime ? ' 路实时译音' : ' 路译音');
            const channels = realtime
                ? await Promise.all(outputs.map(destination => liveChannel({
                    ...destination, session, signal,
                    source: text => {
                        if (running.values().next().value === destination) find('[data-source]').textContent = text;
                    },
                    fail: error => {
                        if (signal.aborted) return;
                        running.delete(destination);
                        if (!running.size) return fail(error);
                        destination.context.close();
                        destination.notice('该路已停止 · ' + problem(error));
                        status.textContent = listening();
                    },
                })))
                : outputs.map(dest => channel(dest.context, dest.language, post, dest.caption, signal));
            signal.throwIfAborted();
            processor = new AudioWorkletNode(capture, 'oneyes-speech', { numberOfOutputs: 0, processorOptions: { realtime } });
            processor.onprocessorerror = () => fail(new Error('麦克风处理异常，请重新开始同传'));
            threshold.oninput();
            saveTargets();
            status.textContent = listening();
            const listen = realtime ? packet => channels.forEach(send => send(packet)) : speechQueue(post, signal, (text, notice) => {
                status.textContent = notice || listening();
                if (!text) return;
                find('[data-source]').textContent = text;
                channels.forEach(send => send(text));
            }, fail);
            processor.port.onmessage = ({ data }) => {
                if (signal.aborted) return;
                if (typeof data === 'number') { meter.value = Math.min(1, data * 6); return; }
                if (!realtime) status.textContent = '正在识别…';
                listen(data);
            };
            capture.createMediaStreamSource(stream).connect(processor);
            await capture.resume();
        } catch (error) {
            if (!signal.aborted) {
                settings.hidden = !desktop || Boolean(session);
                stop(problem(error));
            }
        }
    };
}
