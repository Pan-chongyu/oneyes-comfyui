import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

let nativeNodes = {};
let initializeChinese = false;

async function request(path, options) {
    const response = await api.fetchApi(`/oneyes/${path}`, options);
    if (!response.ok && !response.headers.get('Content-Type')?.includes('application/json')) throw new Error('OneYes 本机连接未就绪，请关闭并重新打开软件');
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || "连接失败，请检查设置后重试"), { status: response.status, code: data.code });
    return data;
}

function dialog(title) {
    const panel = document.createElement("dialog");
    panel.className = "oneyes-dialog";
    const heading = document.createElement("h2"); heading.textContent = title;
    const close = document.createElement("button"); close.textContent = "关闭";
    close.className = "oneyes-close"; close.onclick = () => panel.close();
    panel.append(heading, close);
    panel.addEventListener("close", () => panel.remove());
    document.body.append(panel); panel.showModal();
    return panel;
}

async function showSettings(section = 'account') {
    if (window.oneYesDesktop) return (await import('/oneyes-native.js')).openSettings(section);
    const panel = dialog("OneYes 设置");
    const note = document.createElement("p"); note.textContent = "Key 仅保存在本机，不写入工作流。图片与文字可使用不同分组的 Key。"; panel.append(note);
    const fields = {};
    for (const [name, label] of [["default", "默认 Key"], ["image", "OpenAI / 图片 Key（选填）"], ["text", "文字 Key（选填）"], ["claude", "Claude Key（选填）"], ["gemini", "Gemini Key（选填）"], ["grok", "Grok 图片 Key（选填）"], ["video", "Grok 视频 Key（选填）"], ["audio", "Grok 音频 Key（选填）"], ["jev", "TypeSafe / JEV 决策 Key（选填）"]]) {
        const row = document.createElement("label"); row.textContent = label;
        const input = document.createElement("input"); input.type = "password"; input.autocomplete = "off"; input.placeholder = "留空保留已有 Key";
        row.append(input); panel.append(row); fields[name] = input;
    }
    const status = document.createElement("p"); status.setAttribute("role", "status");
    const save = document.createElement("button"); save.textContent = "保存 Key";
    save.onclick = async () => {
        try {
            const values = Object.fromEntries(Object.entries(fields).filter(([, input]) => input.value.trim()).map(([name, input]) => [name, input.value.trim()]));
            await request("settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(values) });
            Object.values(fields).forEach(input => input.value = ""); status.textContent = "已保存，可选择模型并运行节点";
        } catch (error) { status.textContent = error.message; }
    };
    panel.append(save, status);
}

async function chooseModel(node) {
    const panel = dialog("选择 OneYes 模型");
    const search = document.createElement("input"); search.type = "search"; search.placeholder = "搜索完整模型名称";
    const list = document.createElement("div"); list.className = "oneyes-models";
    const status = document.createElement("p"); status.textContent = "正在读取当前 Key 的可用模型…"; status.setAttribute("role", "status");
    panel.append(search, status, list);
    try {
        const { profile } = nativeNodes[node.comfyClass];
        const { models } = await request(`models/${profile}?node=${encodeURIComponent(node.comfyClass)}`);
        if (!panel.isConnected) return;
        if (!models.length) {
            if (node.comfyClass === 'OneYesInterpreter' && window.oneYesDesktop) {
                status.textContent = '尚未配置翻译模型。登录后可直接用模板默认模型开始同传，系统会自动匹配 Key。';
                return;
            }
            const group = {image: 'OpenAI', text: '文字', claude: 'Claude', gemini: 'Gemini', grok: 'Grok 图片', video: 'Grok / Video', jev: 'TypeSafe / JEV'}[profile];
            status.textContent = `没有适合此节点的模型。请在 OneYes 设置中检查 ${group} 分组的 Key。`;
            return;
        }
        if (!node.comfyClass.startsWith('OneYes')) await app.reloadNodeDefs();
        const render = () => {
            list.replaceChildren();
            const filtered = models.filter(value => value.toLowerCase().includes(search.value.trim().toLowerCase()));
            status.textContent = filtered.length ? `当前节点可选 ${filtered.length} 个模型` : '没有匹配的模型，请换个关键词。';
            for (const model of filtered) {
                const button = document.createElement("button"); button.textContent = model;
                button.onclick = () => { const widget = node.widgets.find(item => item.name === "model"); widget.value = model; widget.callback?.(model); app.graph.setDirtyCanvas(true); panel.close(); };
                list.append(button);
            }
        };
        search.oninput = render; render(); search.focus();
    } catch (error) { status.textContent = error.message; }
}

app.registerExtension({
    name: "OneYes.Integration",
    settings: [{ id: 'OneYes.ChineseUIInitialized', name: '中文界面初始化', type: 'hidden', defaultValue: false }],
    commands: window.oneYesDesktop ? [
        { id: 'OneYes.Account', label: 'OneYes 账户与 Key', function: () => showSettings() },
        { id: 'OneYes.Models', label: 'OneYes 可用模型', function: () => showSettings('models') },
        { id: 'OneYes.Tasks', label: 'OneYes 云端任务', function: () => showSettings('tasks') },
        { id: 'OneYes.Updates', label: 'OneYes 软件更新', function: () => showSettings('updates') },
    ] : [],
    menuCommands: window.oneYesDesktop ? [{ path: ['OneYes'], commands: ['OneYes.Account', 'OneYes.Models', 'OneYes.Tasks', 'OneYes.Updates'] }] : [],
    async init() {
        if (window.oneYesDesktop && !app.ui.settings.getSettingValue('OneYes.ChineseUIInitialized')) {
            initializeChinese = true;
            await app.ui.settings.setSettingValueAsync('Comfy.Locale', 'zh');
        }
        if (window.oneYesDesktop) {
            const { setLocale } = await import('/oneyes-native.js');
            await setLocale(app.ui.settings.getSettingValue('Comfy.Locale'));
        }
        if (window.oneYesDesktop && !app.ui.settings.getSettingValue('Comfy.TutorialCompleted')) await app.ui.settings.setSettingValueAsync('Comfy.TutorialCompleted', true);
        nativeNodes = await request('native-nodes');
    },
    async setup() {
        if (initializeChinese) {
            // Existing English sessions can register node titles before the locale migration.
            await app.reloadNodeDefs();
            await app.ui.settings.setSettingValueAsync('OneYes.ChineseUIInitialized', true);
        }
        const style = document.createElement("style");
        style.textContent = `.oneyes-dialog{background:var(--comfy-menu-bg,#202024);color:var(--input-text,#eee);border:1px solid #6666;border-radius:14px;padding:24px;width:min(520px,90vw);max-height:80vh}.oneyes-dialog::backdrop{background:#0009}.oneyes-dialog h2{font-size:19px;margin:0 70px 20px 0}.oneyes-dialog label{display:block;margin:16px 0 6px}.oneyes-dialog input{display:block;width:100%;box-sizing:border-box;margin:7px 0;padding:10px;background:var(--comfy-input-bg,#303035);color:inherit;border:1px solid #8886;border-radius:7px}.oneyes-dialog button{padding:9px 13px;border-radius:7px;cursor:pointer}.oneyes-close{position:absolute;right:20px;top:18px}.oneyes-models{display:grid;gap:5px;max-height:48vh;overflow:auto}.oneyes-models button{text-align:left;overflow-wrap:anywhere}.oneyes-dialog p{line-height:1.6;font-size:13px}`;
        document.head.append(style);
        if (window.oneYesDesktop) {
            const { openSettings } = await import('/oneyes-native.js');
            window.oneYesDesktop.onOpenSettings(openSettings);
        } else app.ui.settings.addSetting({id:"OneYes.Settings", name:"OneYes API Key", type: () => { const button = document.createElement("button"); button.textContent="打开 OneYes 设置"; button.onclick=showSettings; return button; }});
    },
    nodeCreated(node) {
        if (node.comfyClass === 'OneYesInterpreter') {
            const open = () => import('./interpreter.js').then(module => module.openInterpreter(node, dialog, request, api));
            node.addWidget('button', '打开同传控制台', null, open, { serialize: false });
            node.onExecuted = open;
        }
        if (nativeNodes[node.comfyClass]?.unavailable) {
            node.addWidget("button", "OneYes 暂未接入 · 查看原因", null, () => {
                if (window.oneYesDesktop) return window.oneYesDesktop.confirm({ type: 'info', title: 'ElevenLabs 接口暂不可用', message: nativeNodes[node.comfyClass].unavailable, itemList: [], confirmLabel: '知道了', cancelLabel: '关闭' });
                const panel = dialog("ElevenLabs 接口暂不可用");
                panel.classList.add('oneyes-unavailable');
                const message = document.createElement("p");
                message.textContent = nativeNodes[node.comfyClass].unavailable;
                panel.append(message);
            }, { serialize: false });
            return;
        }
        if (!nativeNodes[node.comfyClass]) return;
        node.addWidget("button", "选择 OneYes 模型", null, () => chooseModel(node), { serialize: false });
        node.addWidget("button", "OneYes 设置", null, showSettings, { serialize: false });
    },
});
