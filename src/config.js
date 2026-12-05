import { DEFAULT_SHORTCUTS, SHORTCUT_ACTIONS, STUDY_SHORTCUT_IDS, normalizeShortcut, normalizeShortcutsMap } from './shortcuts.js';

export const DEFAULT_SYNC_BASE = 'http://localhost:8082';
const SYNC_KEY = 'bili_caption_study_scene_sync';
const LEGACY_KEY = 'bili_caption_mask_v200_cfg';
const GLOBAL_KEY = 'bili_caption_mask_v240_global';
const SERIES_PREFIX = 'bili_caption_mask_v240_series:';
const SHORTCUT_META = new Map(SHORTCUT_ACTIONS.map(action => [action.id, action]));
const V250_GLOBAL_SHORTCUTS = { capture: 'Alt+S', notebook: 'Alt+B', toggleMask: 'Alt+C', editMask: 'Alt+Z', peek: 'Alt' };
const V250_REVIEW_SHORTCUTS = { reveal: 'Space', rateAgain: '1', rateHard: '2', rateGood: '3' };
const DEFAULTS = Object.freeze({
    enabled: true, left: 15, top: 84, width: 70, height: 7.2,
    blur: 14, mode: 'blur', studyTools: false, fluentSync: false,
    shortcuts: DEFAULT_SHORTCUTS
});
const GEOMETRY = new Set(['left', 'top', 'width', 'height']);
const FEATURES = ['studyTools', 'fluentSync'];
const SWITCHES = new Set(['enabled', ...FEATURES]);
const LIMITS = {
    left: [0, 100], top: [0, 100], width: [5, 100], height: [2, 100],
    blur: [0, 40]
};
const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

function isPlain(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isSafe(value, seen = new Set()) {
    if (value === null || typeof value !== 'object') return true;
    if (!isPlain(value) || seen.has(value) || seen.size > 20) return false;
    seen.add(value);
    for (const key of Object.keys(value)) {
        if (UNSAFE.has(key) || !isSafe(value[key], seen)) return false;
    }
    seen.delete(value);
    return true;
}

function parse(value) {
    try {
        const object = typeof value === 'string' ? JSON.parse(value) : value;
        return isPlain(object) && isSafe(object) ? object : null;
    } catch { return null; }
}

function usesV250ShortcutDefaults(stored) {
    const shortcuts = stored?.shortcuts;
    if (!isPlain(shortcuts)) return false;
    const review = Object.entries(V250_REVIEW_SHORTCUTS).filter(([id]) => Object.hasOwn(shortcuts, id));
    const legacy = review.length > 0 || ['singleKeys', 'reviewBatch', 'loopCount'].some(key => Object.hasOwn(stored, key));
    return legacy && Object.entries(V250_GLOBAL_SHORTCUTS).every(([id, spec]) => shortcuts[id] === spec) &&
        review.every(([id, spec]) => shortcuts[id] === spec);
}

function normalize(input) {
    const output = { ...DEFAULTS, shortcuts: { ...DEFAULT_SHORTCUTS } };
    for (const key of Object.keys(DEFAULTS)) {
        const value = input?.[key];
        if (key === 'shortcuts') {
            output.shortcuts = normalizeShortcutsMap(value);
        } else if (SWITCHES.has(key)) {
            if (typeof value === 'boolean') output[key] = value;
        } else if (key === 'mode') {
            if (value === 'blur' || value === 'solid') output[key] = value;
        } else if (typeof value === 'number' && Number.isFinite(value)) {
            const [min, max] = LIMITS[key];
            output[key] = Math.max(min, Math.min(max, value));
        }
    }
    if (output.fluentSync) output.studyTools = true;
    output.left = Math.min(output.left, 100 - output.width);
    output.top = Math.min(output.top, 100 - output.height);
    return output;
}

function onlyGeometry(config) {
    return Object.fromEntries([...GEOMETRY].map(key => [key, config[key]]));
}

function onlyGlobal(config) {
    return Object.fromEntries(Object.keys(DEFAULTS).filter(key => !GEOMETRY.has(key)).map(key => [
        key, key === 'shortcuts' ? { ...config.shortcuts } : config[key]
    ]));
}

/** Settings backed by script-manager storage, with synchronous reads from a GM4 cache. */
export function createConfigStore(options = {}) {
    const gmGet = options.gmGet ?? options.gmGetAsync;
    const gmSet = options.gmSet ?? options.gmSetAsync;
    const asyncRead = !options.gmGet && typeof options.gmGetAsync === 'function';
    const asyncWrite = !options.gmSet && typeof options.gmSetAsync === 'function';
    const useGM = typeof gmGet === 'function' && typeof gmSet === 'function';
    const cache = new Map();
    const loading = new Map();
    let writes = Promise.resolve();
    let disposed = false;

    function checkOpen() { if (disposed) throw new Error('设置存储已关闭'); }

    function seriesKey(seriesId) {
        if (seriesId === undefined || seriesId === null) seriesId = 'global_default';
        if (typeof seriesId !== 'string' || !seriesId.trim() || seriesId.length > 300) throw new Error('剧集标识无效');
        try { return SERIES_PREFIX + encodeURIComponent(seriesId); } catch { throw new Error('剧集标识无效'); }
    }

    function local() {
        return Object.hasOwn(options, 'localStorage') ? options.localStorage : globalThis.localStorage;
    }

    function localRead(key) {
        try { return parse(local()?.getItem(key)); } catch { return null; }
    }

    function readGM(key) {
        if (asyncRead) return cache.get(key) ?? null;
        try {
            if (typeof gmGet !== 'function') return null;
            const value = gmGet(key, null);
            if (value && typeof value.then === 'function') {
                Promise.resolve(value).catch(() => {});
                return null;
            }
            return parse(value);
        } catch { return null; }
    }

    function read(key) {
        return useGM ? readGM(key) : (localRead(key) ?? readGM(key));
    }

    function load(key, refresh = false) {
        if (!asyncRead) return;
        if (loading.has(key)) return loading.get(key);
        if (!refresh && cache.has(key)) return;
        const task = Promise.resolve().then(() => gmGet(key, null)).then(value => {
            if (!disposed) cache.set(key, parse(value));
        }, () => {
            if (!disposed && key === SYNC_KEY) cache.delete(key);
        }).finally(() => loading.delete(key));
        loading.set(key, task);
        return task;
    }

    function serialize(task) {
        const result = writes.then(task);
        writes = result.catch(() => {});
        return result;
    }

    function ready(seriesId, { refresh = false } = {}) {
        const loadSettings = () => Promise.all([load(LEGACY_KEY), load(GLOBAL_KEY, refresh), load(seriesKey(seriesId), refresh)]);
        return refresh && asyncRead ? serialize(loadSettings) : loadSettings();
    }

    function readySync() {
        if (asyncRead) return serialize(() => load(SYNC_KEY, true));
    }

    function legacy() {
        // Local history is a fallback, never a second destination for new writes.
        return read(LEGACY_KEY) || (useGM ? localRead(LEGACY_KEY) : null) || {};
    }

    function get(seriesId) {
        checkOpen();
        const key = seriesKey(seriesId);
        const id = seriesId ?? 'global_default';
        const old = legacy();
        const legacyGlobal = isPlain(old.global) ? old.global : {};
        const legacySeries = isPlain(old.series) && Object.hasOwn(old.series, id) && isPlain(old.series[id]) ? old.series[id] : {};
        const storedGlobal = read(GLOBAL_KEY);
        const mergedGlobal = { ...legacyGlobal, ...storedGlobal };
        for (const key of FEATURES) mergedGlobal[key] = storedGlobal?.[key];
        // Inspect the saved snapshot before legacy fallback fields can be merged into current data.
        if (usesV250ShortcutDefaults(storedGlobal)) mergedGlobal.shortcuts = DEFAULT_SHORTCUTS;
        const global = onlyGlobal(normalize(mergedGlobal));
        const geometry = onlyGeometry(normalize({ ...legacyGlobal, ...legacySeries, ...read(key) }));
        return { ...DEFAULTS, ...global, ...geometry };
    }

    function hasSavedFeature(key) {
        checkOpen();
        return FEATURES.includes(key) && typeof read(GLOBAL_KEY)?.[key] === 'boolean';
    }

    function hasCustomizedStudyShortcut() {
        checkOpen();
        const stored = read(GLOBAL_KEY);
        if (usesV250ShortcutDefaults(stored)) return false;
        return STUDY_SHORTCUT_IDS.some(id => {
            const shortcut = normalizeShortcut(stored?.shortcuts?.[id]);
            return Boolean(shortcut) && shortcut !== DEFAULT_SHORTCUTS[id];
        });
    }

    function writeError(error) {
        if (error?.name === 'QuotaExceededError') return new Error('设置保存失败：浏览器存储空间不足');
        return new Error(`设置保存失败${error?.message ? `：${error.message}` : ''}`);
    }

    function write(key, value) {
        const failed = error => {
            if (key === SYNC_KEY) throw new Error('配对无法保存，请在脚本管理器中检查存储权限。');
            throw writeError(error);
        };
        const cacheWritten = () => { if (asyncRead && !disposed) cache.set(key, value); };
        try {
            checkOpen();
            const serialized = JSON.stringify(value);
            if (useGM) {
                if (typeof gmSet !== 'function') throw new Error('GM 设置写入接口不可用');
                const result = gmSet(key, serialized);
                if (result?.then) return Promise.resolve(result).then(cacheWritten, failed);
                cacheWritten();
            } else {
                const storage = local();
                if (!storage || typeof storage.setItem !== 'function') throw new Error('当前浏览器无法保存设置');
                storage.setItem(key, serialized);
            }
        } catch (error) { failed(error); }
    }

    function patch(seriesId, changes) {
        checkOpen();
        if (!isPlain(changes) || !isSafe(changes)) throw new Error('设置修改内容无效或包含不安全字段');
        const accepted = {};
        for (const [key, value] of Object.entries(changes)) {
            if (!Object.hasOwn(DEFAULTS, key)) throw new Error(`不支持的设置项：${key}`);
            if (value === undefined) continue;
            if (key === 'shortcuts') {
                if (!isPlain(value)) throw new Error('快捷键设置必须是对象');
                const normalized = {};
                for (const [action, spec] of Object.entries(value)) {
                    const meta = SHORTCUT_META.get(action);
                    if (!meta) throw new Error(`不支持的快捷键项：${action}`);
                    if (spec === undefined) continue;
                    const canonical = normalizeShortcut(spec, { allowModifierOnly: meta.allowModifierOnly });
                    if (canonical === null) throw new Error(`快捷键 ${action} 格式无效`);
                    normalized[action] = canonical;
                }
                accepted.shortcuts = normalized;
            } else if (SWITCHES.has(key)) {
                if (typeof value !== 'boolean') throw new Error(`设置 ${key} 必须是开关值`);
                accepted[key] = value;
            } else if (key === 'mode') {
                if (value !== 'blur' && value !== 'solid') throw new Error('遮罩模式必须是 blur 或 solid');
                accepted[key] = value;
            } else if (typeof value !== 'number' || !Number.isFinite(value)) {
                throw new Error(`设置 ${key} 必须是有效数字`);
            } else {
                accepted[key] = value;
            }
        }
        if (accepted.studyTools === false) {
            if (accepted.fluentSync === true) throw new Error('启用 Fluent 同步需要同时启用场景记录库');
            accepted.fluentSync = false;
        } else if (accepted.fluentSync === true) {
            accepted.studyTools = true;
        }
        if (asyncRead || asyncWrite) {
            return serialize(async () => {
                await ready(seriesId);
                return applyPatch(seriesId, accepted);
            });
        }
        return applyPatch(seriesId, accepted);
    }

    function applyPatch(seriesId, accepted) {
        const current = get(seriesId);
        const merged = { ...current, ...accepted };
        if (accepted.shortcuts) merged.shortcuts = { ...current.shortcuts, ...accepted.shortcuts };
        const result = normalize(merged);
        const keys = Object.keys(accepted);
        const saveGlobal = () => {
            if (!keys.some(key => !GEOMETRY.has(key))) return;
            const global = onlyGlobal(result);
            for (const key of FEATURES) {
                if (!Object.hasOwn(accepted, key) && !hasSavedFeature(key)) delete global[key];
            }
            return write(GLOBAL_KEY, global);
        };
        const geometryWrite = keys.some(key => GEOMETRY.has(key)) ? write(seriesKey(seriesId), onlyGeometry(result)) : undefined;
        const lastWrite = geometryWrite?.then ? geometryWrite.then(saveGlobal) : saveGlobal();
        return lastWrite?.then ? lastWrite.then(() => result) : result;
    }

    function reset(seriesId) {
        return patch(seriesId, onlyGeometry(DEFAULTS));
    }

    function dispose() { disposed = true; }
    function getSync() {
        checkOpen();
        const stored = readGM(SYNC_KEY);
        return { base: typeof stored?.base === 'string' && stored.base ? stored.base : DEFAULT_SYNC_BASE,
            token: typeof stored?.token === 'string' ? stored.token : '', auto: stored?.auto === true };
    }

    function setSync({ base, token, auto }) {
        checkOpen();
        if (typeof gmGet !== 'function' || typeof gmSet !== 'function') {
            throw new Error('配对需要 GM_getValue / GM.getValue 与 GM_setValue / GM.setValue 权限。');
        }
        const value = { base, token, auto: auto === true };
        const save = () => {
            const written = write(SYNC_KEY, value);
            return written?.then ? written.then(() => value) : value;
        };
        return asyncRead || asyncWrite ? serialize(save) : save();
    }

    return { get, patch, reset, dispose, ready, readySync, getSync, setSync, hasSavedFeature, hasCustomizedStudyShortcut };
}
