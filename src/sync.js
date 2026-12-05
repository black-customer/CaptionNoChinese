import { DEFAULT_SYNC_BASE } from './config.js';
import { needsSceneSync } from './storage.js';

export function normalizeSyncBase(raw) {
    const value = String(raw).trim().toLowerCase();
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]+)?\/?$/.test(value)) {
        throw new Error(`请输入本机 HTTP 地址，例如 ${DEFAULT_SYNC_BASE}`);
    }
    try { return new URL(value).origin; }
    catch { throw new Error('本机端口无效'); }
}

function normalizePairToken(value) {
    const token = String(value ?? '').trim();
    if (!token) throw new Error('请粘贴 Fluent 的连接口令或配对码');
    if (!/^[\w-]{1,128}$/.test(token)) throw new Error('配对码格式无效，请从 Fluent 重新复制');
    return token;
}

export function parseSyncCode(raw, base = DEFAULT_SYNC_BASE) {
    const value = String(raw).trim();
    const separator = value.indexOf('#');
    if (separator === -1) return { base: normalizeSyncBase(base), token: normalizePairToken(value) };
    return {
        base: normalizeSyncBase(value.slice(0, separator)),
        token: normalizePairToken(value.slice(separator + 1)),
    };
}

export function createSync({ repo, read, request, enabled = () => true }) {
    let pending = Promise.resolve();
    let catchingUp = null;
    let catchUpRequested = false;

    function pairing(draft = read()) {
        const token = normalizePairToken(draft?.token);
        return { base: normalizeSyncBase(draft.base), token, auto: draft.auto === true };
    }

    async function pairingScope({ base, token }) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(base + '\n' + token));
        return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    }

    function send({ base, token }, endpoint, notes) {
        if (!enabled()) throw new Error('本机 Fluent 同步已关闭');
        if (typeof request !== 'function') throw new Error('缺少 GM_xmlhttpRequest / GM.xmlHttpRequest 权限');
        const url = base + '/api/captures/scenes/' + endpoint;
        const headers = { 'X-Scene-Sync-Token': token };
        if (notes) headers['Content-Type'] = 'application/json';
        return new Promise((resolve, reject) => {
            let handle;
            const timeout = endpoint === 'ping' ? 2000 : 8000;
            const timer = setTimeout(() => {
                failed();
                try { handle?.abort?.(); } catch { /* The timeout has already settled the request. */ }
            }, timeout);
            function failed() {
                clearTimeout(timer);
                reject(new Error('无法连接本机 Fluent，请先启动 Fluent，再测试连接'));
            }
            function loaded(response) {
                clearTimeout(timer);
                if (!response) { failed(); return; }
                if (response.finalUrl && response.finalUrl !== url) {
                    reject(new Error('本机连接返回了意外响应'));
                    return;
                }
                if (response.status === 403) { reject(new Error('Fluent 拒绝配对，请确认配对码和服务版本')); return; }
                if (response.status !== 200) {
                    const error = new Error('桌面端拒绝了此请求');
                    error.status = response.status;
                    reject(error);
                    return;
                }
                try {
                    resolve(JSON.parse(response.responseText));
                } catch (error) { reject(new Error('本机连接返回了意外响应', { cause: error })); }
            }
            try {
                handle = request({
                    method: notes ? 'POST' : 'GET', url, headers, timeout,
                    redirect: 'error', anonymous: true,
                    data: notes ? JSON.stringify({ notes }) : undefined,
                    onerror: failed, ontimeout: failed, onabort: failed, onload: loaded,
                });
                if (handle?.then) Promise.resolve(handle).then(response => {
                    if (response?.status !== undefined) loaded(response);
                }, failed);
            } catch { failed(); }
        });
    }

    async function probe(options) {
        const result = await send(options, 'ping');
        if (result?.ok !== true) throw new Error('本机连接返回了意外响应');
    }

    function enqueue(task) {
        const run = pending.then(task);
        pending = run.catch(() => {});
        return run;
    }

    async function deliver(options, scope, ids, automatic = false) {
        const counts = { imported: 0, updated: 0, skipped: 0 };
        for (const id of new Set(ids)) {
            const receipt = await repo.getSyncReceipt(scope, id);
            if (receipt) {
                const current = await repo.get(id);
                if (!current) continue;
                if (!needsSceneSync(current, receipt)) {
                    counts.skipped++;
                    continue;
                }
            }
            const note = await repo.syncNote(id);
            if (!note) continue;
            const currentPairing = pairing();
            if (currentPairing.base !== options.base || currentPairing.token !== options.token) {
                throw new Error('配对设置已变更，请重试');
            }
            if (automatic && !currentPairing.auto) return counts;
            // A single-record batch keeps the acknowledgement tied to one ID and fits large images.
            let result;
            try { result = await send(options, 'inbox', [note]); }
            catch (error) {
                if (automatic && [413, 422].includes(error.status)) continue;
                throw error;
            }
            if (result?.imported === 1 && result.duplicates === 0) counts.imported++;
            else if (result?.imported === 0 && result.updated === 1 && result.duplicates === 0) counts.updated++;
            else if (result?.imported === 0 && result.duplicates === 1) {
                if (receipt && result.updated === undefined) {
                    if (automatic) continue;
                    throw new Error('请更新桌面学习器后重试补同步备注');
                }
                counts.skipped++;
            } else throw new Error('桌面端未确认收到记录');
            await repo.markSynced(scope, id, note.updatedAt);
        }
        return counts;
    }

    function push(ids) {
        return enqueue(async () => {
            if (!enabled()) throw new Error('本机 Fluent 同步已关闭');
            const options = pairing();
            return deliver(options, await pairingScope(options), ids);
        });
    }

    function syncPending() {
        catchUpRequested = true;
        catchingUp ??= enqueue(async () => {
            do {
                catchUpRequested = false;
                try {
                    const options = pairing();
                    if (!enabled() || !options.auto) return;
                    const scope = await pairingScope(options);
                    const ids = await repo.listPendingSync(scope);
                    if (!ids.length) continue;
                    await probe(options);
                    await deliver(options, scope, ids, true);
                } catch { break; }
            } while (catchUpRequested);
        }).finally(() => { catchingUp = null; });
        return catchingUp;
    }

    async function status() {
        if (!enabled() || !read()?.token) return null;
        const options = pairing();
        const ids = await repo.listPendingSync(await pairingScope(options));
        return { href: options.base + '/bridge?tab=scenes', pending: ids.length };
    }

    return { ping: async draft => probe(pairing(draft)), push, syncPending, status };
}
