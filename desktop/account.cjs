const { brokerCall } = require('./account-broker.cjs');
const { randomUUID } = require('node:crypto');

const bases = ['https://oneyes.ai/api/v1', 'https://api.oneyes.ai/api/v1'];
const KEY_NAME = 'ComfyUI_工作流';
const INTERPRETER_KEYS = ['text', 'audio'];

function interpreterGroup(role, model, group) {
    if (role === 'audio') return nativeGroups.audio(group);
    if (/^deepseek-/i.test(model)) return /^deepseek$/i.test(group.platform) && /^deepseek$/i.test(group.name);
    return /^(gpt-|chatgpt-|o[134](?:-|$))/i.test(model) && /^openai$/i.test(group.platform) && /^s?vip$/i.test(group.name);
}
const nativeGroups = {
    claude: group => /^(anthropic|claude)$/i.test(group.platform),
    gemini: group => /^(gemini|google)$/i.test(group.platform),
    grok: group => /^grok$/i.test(group.platform) && !/^(video|audio|音频)$/i.test(group.name),
    video: group => /^grok$/i.test(group.platform) && /^video$/i.test(group.name),
    audio: group => /^grok$/i.test(group.platform) && /^(audio|音频)$/i.test(group.name),
    jev: group => /^typesafe$/i.test(group.platform) && /^jev$/i.test(group.name),
};

function configuredProfiles(session) {
    // Versions before JEV stored a single flag for the four existing platform choices.
    return session.native_profiles_configured === true ? ['claude', 'gemini', 'grok', 'video'] : session.native_profiles_configured || [];
}

function safeAvatar(value) {
    if (typeof value !== 'string') return '';
    value = value.trim();
    if (/^data:image\/(?:jpeg|png|webp|gif|avif);base64,[a-z0-9+/]+={0,2}$/i.test(value)) return value;
    if (!/^https:\/\//i.test(value) && !/^\/(?!\/)/.test(value)) return '';
    try {
        const url = new URL(value, 'https://oneyes.ai');
        return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
    } catch { return ''; }
}
function safeUser(value) {
    if (!Number.isSafeInteger(value?.id) || value.id <= 0) throw new Error('OneYes 账户资料无效');
    return { id: value.id, email: String(value.email || ''), username: String(value.username || ''), balance: Number(value.balance) || 0, avatar_url: safeAvatar(value.avatar_url) };
}
function usable(key) {
    return key?.status === 'active' && !(key.expires_at && Date.parse(key.expires_at) <= Date.now()) && !(Number(key.quota) > 0 && Number(key.quota_used) >= Number(key.quota));
}
function safeGroup(group) {
    return { id: group.id, name: String(group.name || '').trim(), platform: String(group.platform || '').trim() };
}
function safeKey(key) {
    return { id: key.id, name: String(key.name || ''), group_id: key.group_id, usable: usable(key), group: key.group ? safeGroup(key.group) : null };
}
function createAccount({ store, vault, fetcher, broker = brokerCall, websiteLogin }) {
    let session, access, challenge, connected = false, error = '', queue = Promise.resolve();
    const pendingInterpreters = new Set();
    const view = () => ({ user: session?.user || null, source: session?.source, profiles: session?.profiles, connected, error, requires_2fa: Boolean(challenge) });
    async function raw(method, path, payload, token) {
        for (let index = 0; index < bases.length; index++) {
            let response;
            try {
                response = await fetcher(bases[index] + path, {
                    method, redirect: 'manual', signal: AbortSignal.timeout(30000), headers: { 'Content-Type': 'application/json', 'Accept-Language': 'zh-CN', ...(token ? { Authorization: 'Bearer ' + token, 'X-User-UI-Request': '1' } : {}),
                        ...(path === '/keys' && payload?.client_request_id ? { 'Idempotency-Key': payload.client_request_id } : {}) },
                    ...(method === 'GET' ? {} : { body: JSON.stringify(payload || {}) }),
                });
            } catch {
                if (method === 'GET' && index + 1 < bases.length) continue;
                throw new Error(method === 'GET' ? '无法连接 OneYes，请检查网络后刷新' : '未能确认请求结果，请检查网络后重试；新建 Key 前请先刷新列表');
            }
            if (response.status >= 300 && response.status < 400) throw new Error('OneYes 接口发生重定向，已停止请求');
            if (method === 'GET' && index + 1 < bases.length && (response.status === 408 || response.status >= 500)) continue;
            const body = await response.json().catch(() => null);
            if (!response.ok || !body || (body.code !== undefined && body.code !== 0)) {
                const failure = new Error(response.status === 401 ? '登录已过期或邮箱、密码不正确，请重新登录' : response.status === 403 ? '账户或操作受到限制，请在官网确认' : response.status === 429 ? '操作过于频繁，请稍后重试' : `OneYes 请求未完成（${response.status}），请检查输入或在官网确认`);
                failure.status = response.status;
                throw failure;
            }
            return body.code !== undefined ? body.data : body;
        }
    }
    async function save(next) { await store.write(next); session = next; }
    async function accept(next, token) {
        if (next.user.id === session?.user?.id && session.profiles) {
            next.profiles = session.profiles;
            next.native_profiles_configured = session.native_profiles_configured;
        }
        await vault.clearAccount(next.user.id);
        await save(next);
        access = token; challenge = null; connected = true; error = '';
        return view();
    }
    async function refresh() {
        if (!session.refresh_token) throw new Error('请重新登录 OneYes');
        try {
            const data = await raw('POST', '/auth/refresh', { refresh_token: session.refresh_token });
            if (!data?.access_token) throw new Error('登录响应缺少令牌，请重新登录');
            await save({ ...session, refresh_token: data.refresh_token || session.refresh_token });
            access = data.access_token;
        } catch (failure) {
            connected = false;
            if ([401, 403].includes(failure.status)) { access = null; await vault.clearAccount(); await save({ disabled: true }); }
            throw failure;
        }
    }
    async function request(method, path, payload) {
        if (!access) await refresh();
        try { return await raw(method, path, payload, access); }
        catch (failure) {
            if (failure.status !== 401) throw failure;
            await refresh();
            return raw(method, path, payload, access);
        }
    }
    async function shared() { return accept({ source: 'desktop', user: safeUser(await broker('profile')) }); }
    async function listKeys() {
        const items = [], ids = new Set();
        for (let page = 1; ; page++) {
            const data = session.source === 'desktop' ? await broker('keys', { page }, session.user.id) : await request('GET', `/keys?page=${page}&page_size=100`);
            if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.total) || data.total < 0) throw new Error('Key 列表格式无效，请刷新');
            for (const item of data.items) {
                if (!Number.isSafeInteger(item.id) || item.id <= 0 || ids.has(item.id)) throw new Error('Key 列表发生变化，请刷新');
                ids.add(item.id); items.push(item);
            }
            if (items.length >= data.total) return items;
            if (!data.items.length) throw new Error('Key 列表未读取完整，请刷新');
        }
    }
    async function groups() {
        const values = session.source === 'desktop' ? await broker('groups', {}, session.user.id) : await request('GET', '/groups/available');
        if (!Array.isArray(values)) throw new Error('分组列表格式无效，请刷新');
        return values.map(safeGroup);
    }
    async function key(id, { expectedGroupId, requireJev = false, interpreter = false } = {}) {
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error('请选择有效的 Key');
        const value = session.source === 'desktop' ? await broker('key', { id }, session.user.id) : await request('GET', `/keys/${id}`);
        if (value?.id !== id || !usable(value) || typeof value.key !== 'string' || !value.key.trim() || /[\r\n\0]/.test(value.key)) throw new Error('Key 已删除、停用、过期或额度耗尽，请刷新列表');
        const groupId = value.group_id === undefined ? value.group?.id : value.group_id;
        if (expectedGroupId != null && (interpreter || groupId !== undefined) && groupId !== expectedGroupId) throw new Error('Key 分组已变化，请刷新列表并确认');
        if (interpreter && (value.user_id != null && value.user_id !== session.user.id || /[*•…]/.test(value.key))) throw new Error('同传 Key 不可用，请重新登录');
        if (requireJev) {
            const group = value.group?.id === groupId && value.group?.platform && value.group?.name
                ? safeGroup(value.group) : (await groups()).find(item => item.id === groupId);
            if (!group || !nativeGroups.jev(group)) throw new Error('请选择 TypeSafe 平台 JEV 分组的 Key');
        }
        return value.key;
    }
    async function supportsInterpreter(secret, required) {
        for (const base of bases) {
            let response;
            try {
                response = await fetcher(new URL('/v1/models', base).href, {
                    method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(30000),
                    headers: { Authorization: 'Bearer ' + secret, Accept: 'application/json' },
                });
            } catch { continue; }
            if (response.status === 401 || response.status === 403) return false;
            if (response.status === 408 || response.status >= 500) continue;
            if (!response.ok) throw new Error('无法核对同传模型权限，请稍后重试');
            const result = await response.json().catch(() => null);
            if (!Array.isArray(result?.data)) throw new Error('同传模型列表格式异常，请刷新后重试');
            if (required === 'realtime') return result.data.some(item => ['grok-voice-latest', 'grok-voice-3.0'].includes(item?.id));
            return required.every(model => result.data.some(item => item?.id === model));
        }
        throw new Error('无法连接 OneYes，请检查网络后重新开始同传');
    }
    async function interpreterKeys({ model, missing, account_id, mode }, job) {
        const ensureActive = () => {
            if (job.cancelled || session.user?.id !== account_id) throw new Error('同传已停止或登录账号已变更');
        };
        ensureActive();
        if (!connected || challenge) throw new Error('请先登录 OneYes 或重新连接主客户端');
        const realtime = mode === 'realtime';
        if ((!realtime && (typeof model !== 'string' || !model.trim())) || !Array.isArray(missing) || !missing.length ||
            missing.some(role => realtime ? role !== 'audio' : !INTERPRETER_KEYS.includes(role))) throw new Error('请选择有效的同传模型');
        const available = await groups();
        ensureActive();
        const items = await listKeys();
        const plans = [];
        for (const role of new Set(missing)) {
            ensureActive();
            const allowed = available.filter(g => Number.isSafeInteger(g.id) && g.id > 0 && interpreterGroup(role, model, g));
            const rank = g => role === 'audio' ? Number(g.id === 25) : Number(/^svip$/i.test(g.name));
            allowed.sort((a, b) => rank(b) - rank(a) || a.id - b.id);
            const required = role === 'text' ? [model] : mode === 'realtime' ? 'realtime' : ['grok-stt', 'grok-tts'];
            const title = role === 'audio' ? 'Grok 音频' : '翻译模型';
            if (!allowed.length) throw new Error('没有匹配的' + title + '分组，请检查账号权限或手动配置 Key');
            let secret, create;
            for (const group of allowed) {
                const candidates = items.filter(item => (item.group_id ?? item.group?.id) === group.id);
                if (!candidates.length && (role !== 'audio' || group.id === 25 && group.name === '音频')) create ||= group;
                const usableKeys = candidates.filter(usable).sort((a, b) => Number(b.name === KEY_NAME) - Number(a.name === KEY_NAME) || a.id - b.id);
                for (const item of usableKeys) {
                    ensureActive();
                    const candidate = await key(item.id, { expectedGroupId: group.id, interpreter: true });
                    ensureActive();
                    if (await supportsInterpreter(candidate, required)) { secret = candidate; break; }
                }
                if (secret) break;
            }
            if (!secret && !create) throw new Error(title + ' Key 已失效或无模型权限，请在 OneYes 设置中更换 Key 或模型');
            plans.push({ role, secret, create, required, title });
        }
        const changes = {};
        for (const plan of plans) {
            ensureActive();
            if (!plan.secret) {
                const group_id = plan.create.id;
                let created;
                if (session.source === 'desktop') {
                    try { created = await broker('create_comfy_interpreter_key', { group_id }, session.user.id); }
                    catch (failure) {
                        if (/不支持的.*账户操作/.test(failure.message)) throw new Error('请更新 OneYes 客户端，或在本软件直接登录后开始同传');
                        throw failure;
                    }
                } else {
                    created = await request('POST', '/keys', { name: KEY_NAME, group_id, client_request_id: randomUUID() });
                }
                if (!Number.isSafeInteger(created?.id) || created.id <= 0 || created.group_id !== group_id || !usable(created)) {
                    throw new Error('新建同传 Key 的结果待确认，请刷新账号后重试');
                }
                ensureActive();
                plan.secret = await key(created.id, { expectedGroupId: group_id, interpreter: true });
                if (!await supportsInterpreter(plan.secret, plan.required)) throw new Error(plan.title + '分组未提供所需模型，请检查账号权限');
            }
            changes['interpreter_' + plan.role] = plan.secret;
        }
        ensureActive();
        if (session.source === 'desktop' && safeUser(await broker('profile')).id !== account_id) {
            connected = false;
            await vault.clearAccount();
            throw new Error('主客户端账号已切换，请重新连接');
        }
        ensureActive();
        await vault.saveInterpreter(account_id, changes);
        return { configured: true };
    }
    async function call(operation, args = {}, job) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('账户参数无效');
        session ||= await store.read();
        if (operation === 'restore') {
            try {
                if (session.source === 'desktop') {
                    const user = safeUser(await broker('profile'));
                    if (user.id !== session.user?.id) { await vault.clearAccount(); connected = false; throw new Error('主客户端账号已切换，请点击重新连接'); }
                    return await accept({ ...session, user });
                }
                if (session.source === 'login') {
                    await refresh();
                    const user = safeUser(await request('GET', '/auth/me'));
                    if (user.id !== session.user?.id) { await vault.clearAccount(); access = null; await save({ disabled: true }); throw new Error('登录账号已变化，请重新登录'); }
                    return await accept({ ...session, user }, access);
                }
                return view();
            } catch (failure) { connected = false; error = failure.message; return view(); }
        }
        if (operation === 'reuse') return shared();
        if (operation === 'website-login') {
            const tokens = await websiteLogin();
            const user = safeUser(await raw('GET', '/auth/me', undefined, tokens.access_token));
            return accept({ source: 'login', user, refresh_token: tokens.refresh_token }, tokens.access_token);
        }
        if (operation === 'login' || operation === 'login-2fa') {
            let payload;
            if (operation === 'login') {
                challenge = null;
                if (typeof args.email !== 'string' || typeof args.password !== 'string' || !args.email.trim() || !args.password) throw new Error('请输入邮箱和密码');
                const settings = await raw('GET', '/settings/public');
                if (settings.turnstile_enabled || settings.tencent_captcha_enabled || settings.aliyun_captcha_enabled || settings.login_agreement_enabled) throw new Error('登录需要官网验证，请点击“网站登录”在本软件完成验证，或手动填写 API Key');
                payload = { email: args.email.trim(), password: args.password };
            } else {
                if (!challenge || typeof args.code !== 'string' || !args.code.trim()) throw new Error('请输入二次验证码，或重新登录');
                payload = { temp_token: challenge, totp_code: args.code.trim() };
            }
            const data = await raw('POST', operation === 'login' ? '/auth/login' : '/auth/login/2fa', payload);
            if (data?.requires_2fa && data.temp_token) { challenge = data.temp_token; return view(); }
            if (!data?.access_token || !data.refresh_token) throw new Error('登录响应不完整，请重新登录');
            return accept({ source: 'login', user: safeUser(data.user), refresh_token: data.refresh_token }, data.access_token);
        }
        if (operation === 'logout') {
            const old = session, token = access;
            await vault.clearAccount();
            await save({ disabled: true }); access = null; challenge = null; connected = false; error = '';
            if (old.source === 'login' && old.refresh_token) {
                try { await raw('POST', '/auth/logout', { refresh_token: old.refresh_token }, token); } catch { /* Local logout is durable even offline. */ }
            }
            return view();
        }
        if (!session.user || args.account_id !== session.user.id) throw new Error('登录账号已变更，请重新连接');
        if (operation === 'interpreter-keys') return interpreterKeys(args, job);
        if (operation === 'catalog') return { groups: await groups(), keys: (await listKeys()).map(safeKey) };
        if (operation === 'auto-configure') {
            const configured = await vault.status();
            const checked = configuredProfiles(session);
            if ((configured.default || configured.image && configured.text) && Object.keys(nativeGroups).every(name => checked.includes(name) || configured[name])) return view();
            try {
                if (!connected) return view();
                const availableGroups = await groups(), keys = (await listKeys()).map(safeKey).filter(value => value.usable);
                const groupFor = value => availableGroups.find(group => group.id === value.group_id) || value.group || {};
                const selectedKey = value => key(value.id, { expectedGroupId: groupFor(value).id });
                const rank = value => { const group = groupFor(value); return (/^svip$/i.test(group.name) ? 20 : /^vip$/i.test(group.name) ? 10 : 0) + (value.name === KEY_NAME ? 1 : 0); };
                let image = keys.filter(value => /^openai$/i.test(groupFor(value).platform)).sort((a, b) => rank(b) - rank(a) || a.id - b.id)[0];
                if (!image && !configured.default && !configured.image && session.source === 'login') {
                    const group = availableGroups.filter(value => /^openai$/i.test(value.platform) && /^(s?vip)$/i.test(value.name)).sort((a, b) => Number(/^svip$/i.test(b.name)) - Number(/^svip$/i.test(a.name)) || a.id - b.id)[0];
                    if (group) image = await call('create-key', { account_id: session.user.id, group_id: group.id });
                }
                const text = keys.find(value => /^deepseek$/i.test(groupFor(value).platform) && /^deepseek$/i.test(groupFor(value).name)) || image;
                const changes = {}, profiles = { ...session.profiles };
                if (!configured.default && !configured.image && image) { changes.image = await selectedKey(image); changes.default = changes.image; profiles.image = image.id; }
                if (!configured.default && !configured.text && text) { changes.text = image?.id === text.id && changes.image ? changes.image : await selectedKey(text); profiles.text = text.id; }
                for (const [profile, matches] of Object.entries(nativeGroups)) {
                    if (configured[profile] || checked.includes(profile)) continue;
                    const candidates = keys.filter(value => matches(groupFor(value)));
                    const selected = candidates.sort((a, b) => rank(b) - rank(a) || a.id - b.id)[0];
                    if (selected) { changes[profile] = await selectedKey(selected); profiles[profile] = selected.id; }
                }
                if (Object.keys(changes).length) await vault.saveAccount(session.user.id, changes);
                await save({ ...session, profiles, native_profiles_configured: Object.keys(nativeGroups) });
                error = !configured.default && !configured.image && !image ? '已登录，暂无可用的图片 Key；请选择或新建 Key，也可直接打开本地画布。' : '';
            } catch (failure) { error = `已登录，自动配置未完成：${failure.message}。可在下方选择 Key。`; }
            return view();
        }
        if (operation === 'configure') {
            const image = await key(args.image_id), text = args.text_id === args.image_id ? image : await key(args.text_id);
            const changes = { default: image, image, text }, profiles = { ...session.profiles, image: args.image_id, text: args.text_id };
            const checked = new Set(configuredProfiles(session));
            for (const name of Object.keys(nativeGroups)) {
                const id = args[name + '_id'];
                if (id == null) continue;
                changes[name] = id ? await key(id, { requireJev: name === 'jev' }) : '';
                checked.add(name);
                if (id) profiles[name] = id; else delete profiles[name];
            }
            await vault.saveAccount(session.user.id, changes);
            await save({ ...session, profiles, native_profiles_configured: [...checked] });
            connected = true; error = '';
            return { configured: await vault.status() };
        }
        if (operation === 'create-key') {
            if (session.source !== 'login') throw new Error('复用模式请在 OneYes 客户端新建 Key 后刷新，或退出后在本软件直接登录创建');
            if (!Number.isSafeInteger(args.group_id) || !(await groups()).some(group => group.id === args.group_id)) throw new Error('所选分组已不可用，请刷新');
            const matches = (await listKeys()).filter(item => item.name === KEY_NAME && item.group_id === args.group_id).sort((a, b) => a.id - b.id);
            if (matches.length) {
                const existing = matches.find(usable);
                if (!existing) throw new Error('该分组的 ComfyUI Key 已停用、过期或额度耗尽，请先在官网处理');
                return safeKey(existing);
            }
            const created = await request('POST', '/keys', { name: KEY_NAME, group_id: args.group_id });
            if (!Number.isSafeInteger(created?.id) || created.group_id !== args.group_id || !usable(created)) throw new Error('新建 Key 结果待确认，请先刷新列表');
            return safeKey(created);
        }
        throw new Error('不支持的账户操作');
    }
    return {
        state: view,
        call(operation, args) {
            if (operation === 'cancel-interpreter') {
                for (const job of pendingInterpreters) {
                    if (args?.request_id && args.request_id === job.id) job.cancelled = true;
                }
                return Promise.resolve();
            }
            if (['logout', 'reuse', 'login', 'login-2fa', 'website-login'].includes(operation)) {
                for (const job of pendingInterpreters) job.cancelled = true;
            }
            const job = operation === 'interpreter-keys' && { id: args?.request_id, cancelled: false };
            if (job) pendingInterpreters.add(job);
            const next = queue.then(() => call(operation, args, job)).finally(() => {
                if (job) pendingInterpreters.delete(job);
            });
            queue = next.catch(() => {});
            return next;
        },
    };
}
module.exports = { createAccount, usable };
