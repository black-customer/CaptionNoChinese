import { normalizeSource as canonicalSource } from './player.js';

const DB_NAME = 'BiliCaptionStudyDB';
const DB_VERSION = 2;
const LEGACY_KEY = 'bili_caption_notes_v200';
const MIGRATION_KEY = 'legacy-v200-imported';
const FORMAT = 'caption-study-backup';
const MAX_NOTES = 5000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CONTEXT_BYTES = 2 * 1024 * 1024;
const MAX_BACKUP_BYTES = 100 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const REVIEW_STATES = new Set(['new', 'learning', 'mastered']);
const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function fail(message) { throw new Error(message); }

function checkObject(value, label = '数据', seen = new Set()) {
    if (value === null || typeof value !== 'object' || value instanceof Blob) return;
    if (seen.has(value)) fail(`${label}不能包含循环引用`);
    if (seen.size > 20) fail(`${label}嵌套层级过深`);
    seen.add(value);
    if (!Array.isArray(value)) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) fail(`${label}必须是普通 JSON 对象`);
    }
    for (const key of Object.keys(value)) {
        if (BAD_KEYS.has(key)) fail(`${label}包含不安全字段：${key}`);
        checkObject(value[key], label, seen);
    }
    seen.delete(value);
}

function text(value, fallback = '', max = 20000, label = '文本') {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string' || value.length > max) fail(`${label}必须是长度不超过 ${max} 的文本`);
    return value;
}

function number(value, fallback, label, max = Number.MAX_SAFE_INTEGER) {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) fail(`${label}不是有效的非负数字`);
    return value;
}

function optionalTime(value, label) {
    return value === undefined || value === null ? null : number(value, null, label);
}

function counter(value, label) {
    if (value === undefined || value === null) return 0;
    if (!Number.isInteger(value) || value < 0 || value > 1000000) fail(`${label}必须是不超过 1000000 的非负整数`);
    return value;
}

function normalizeSource(value) {
    if (value === undefined || value === null) value = {};
    if (typeof value !== 'object' || Array.isArray(value)) fail('视频来源格式无效');
    let url = text(value.url, '', 4096, '视频地址');
    if (url) {
        let parsed;
        try { parsed = new URL(url); } catch { fail('视频地址无效'); }
        const host = parsed.hostname.toLowerCase();
        if (!['http:', 'https:'].includes(parsed.protocol) ||
            !(host === 'bilibili.com' || host.endsWith('.bilibili.com')) ||
            parsed.username || parsed.password || parsed.port) fail('视频地址必须是 B 站的 HTTP/HTTPS 地址');
        parsed.protocol = 'https:';
        url = parsed.href;
    }
    const page = number(value.page, 1, '视频分 P', 100000);
    if (!Number.isInteger(page) || page < 1) fail('视频分 P 必须是正整数');
    return {
        url,
        videoId: text(value.videoId, '', 200, '视频 ID') || null,
        episodeId: text(value.episodeId, '', 200, '分集 ID') || null,
        page,
        sourceId: text(value.sourceId, '', 500, '来源 ID')
    };
}

function imageSize(url, maxBytes = MAX_IMAGE_BYTES) {
    const limitMessage = `单张截图不能超过 ${maxBytes / 1024 / 1024} MiB`;
    if (typeof url !== 'string') fail('截图必须是图片 data URL');
    if (url.length > maxBytes * 4 / 3 + 100) fail(limitMessage);
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]*={0,2})$/.exec(url);
    if (!match || !match[2] || match[2].length % 4 !== 0) fail('截图只支持 JPEG、PNG 或 WebP 的 base64 data URL');
    const bytes = match[2].length / 4 * 3 - (match[2].endsWith('==') ? 2 : match[2].endsWith('=') ? 1 : 0);
    if (bytes > maxBytes) fail(limitMessage);
    return bytes;
}

function imageFields(input, maxBytes = MAX_IMAGE_BYTES) {
    if (input.imageBlob != null) {
        if (!(input.imageBlob instanceof Blob) || !IMAGE_TYPES.has(input.imageBlob.type) || input.imageBlob.size === 0) {
            fail('截图 Blob 必须是 JPEG、PNG 或 WebP 图片');
        }
        if (input.imageBlob.size > maxBytes) fail(`单张截图不能超过 ${maxBytes / 1024 / 1024} MiB`);
        return { imageBlob: input.imageBlob };
    }
    if (input.imageUrl == null || input.imageUrl === '') return null;
    imageSize(input.imageUrl, maxBytes);
    return { imageUrl: input.imageUrl };
}

function normalizeMaskRect(rect) {
    if (rect === undefined) return undefined;
    if (!rect || typeof rect !== 'object' || Array.isArray(rect)) fail('遮罩位置格式无效');
    return Object.fromEntries(['left', 'top', 'width', 'height'].map(key => {
        if (!Object.hasOwn(rect, key)) fail('遮罩位置必须包含左边距、上边距、宽度和高度');
        return [key, number(rect[key] ?? null, undefined, '遮罩位置', 100)];
    }));
}

function normalizeContextFrames(frames) {
    if (frames === undefined) return [];
    if (!Array.isArray(frames) || frames.length > 2) fail('前序画面最多保留 2 张');
    return Array.from(frames, frame => {
        if (!frame || !Number.isFinite(frame.offsetSec) || frame.offsetSec >= 0) fail('前序画面时间偏移无效');
        const image = imageFields(frame, MAX_CONTEXT_BYTES);
        if (!image) fail('前序画面缺少图片');
        return { offsetSec: frame.offsetSec, ...image };
    });
}

function splitNote(input, { legacy = false, seriesId } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('卡片格式无效');
    checkObject(input, '卡片');
    const id = text(input.id, '', 200, '卡片 ID');
    const sid = text(input.seriesId, seriesId || '', 300, '剧集 ID');
    if (!id.trim() || !sid.trim()) fail('卡片必须包含 ID 和剧集 ID');
    const createdAt = number(input.createdAt, legacy ? 0 : Date.now(), '创建时间');
    const time = number(input.time, 0, '视频时间', 31 * 24 * 3600);
    const reviewState = input.reviewState ?? 'new';
    if (!REVIEW_STATES.has(reviewState)) fail('复习状态必须是 new、learning 或 mastered');
    const tags = input.tags ?? [];
    if (!Array.isArray(tags) || tags.length > 30) fail('标签必须是数组，且不能超过 30 个');
    const cleanedTags = [...new Set(tags.map(tag => {
        if (typeof tag !== 'string') fail('每个标签都必须是文本');
        return text(tag, '', 100, '标签').trim();
    }).filter(Boolean))];
    // Preserve legacy tags and schedule fields in the v1 backup format.
    const interval = input.interval === undefined || input.interval === null ? 0 : number(input.interval, 0, '复习间隔', 36500);
    const image = imageFields(input);
    const contextFrames = normalizeContextFrames(input.contextFrames);
    const maskRect = normalizeMaskRect(input.maskRect);
    const captionText = text(input.captionText, '', 500, '软字幕');
    const media = image || contextFrames.length ? { id, ...image } : null;
    if (contextFrames.length) media.contextFrames = contextFrames;
    const note = {
        id,
        seriesId: sid,
        seriesTitle: text(input.seriesTitle, '未知剧集', 1000, '剧集标题'),
        epTitle: text(input.epTitle, '', 1000, '分集标题'),
        source: normalizeSource(input.source),
        time,
        timeStr: text(input.timeStr, `${String(Math.floor(time / 60)).padStart(2, '0')}:${String(Math.floor(time % 60)).padStart(2, '0')}`, 100, '时间显示'),
        userNote: text(input.userNote, '', 100000, '笔记'),
        tags: cleanedTags,
        reviewState,
        dueAt: optionalTime(input.dueAt, '下次复习时间'),
        interval,
        reps: counter(input.reps, '复习次数'),
        lapses: counter(input.lapses, '忘记次数'),
        lastReviewedAt: optionalTime(input.lastReviewedAt, '最近复习时间'),
        createdAt,
        updatedAt: number(input.updatedAt, createdAt, '修改时间'),
        hasImage: Boolean(image)
    };
    if (maskRect) note.maskRect = maskRect;
    if (input.captionText !== undefined) note.captionText = captionText;
    return { note, media };
}

function storageError(error, fallback) {
    if (error?.name === 'QuotaExceededError') return new Error('浏览器存储空间不足，请导出备份并清理空间后重试');
    if (error?.name === 'AbortError') return new Error(`${fallback}：数据库事务已中止，请重试`);
    return new Error(`${fallback}${error?.message ? `：${error.message}` : ''}`);
}

function matchesScope(note, seriesId, sourceId) {
    return (seriesId === null || note.seriesId === seriesId) &&
        (sourceId === null || note.source?.sourceId === sourceId ||
            (!note.source?.sourceId && canonicalSource(note.source?.url)?.sourceId === sourceId));
}

function filterNotes(seriesId, sourceId, query) {
    if (seriesId !== null) text(seriesId, '', 300, '剧集 ID');
    if (sourceId !== null) text(sourceId, '', 500, '来源 ID');
    const needle = text(query, '', 1000, '搜索词').trim().toLocaleLowerCase();
    return note => matchesScope(note, seriesId, sourceId) &&
        (!needle || [note.seriesTitle, note.epTitle, note.userNote, ...(note.tags || [])].join('\n').toLocaleLowerCase().includes(needle));
}

export function timestampUrl(note) {
    const source = canonicalSource(note.source?.url) || canonicalSource(note.source);
    if (!source) return null;
    const url = new URL(source.url);
    url.searchParams.set('t', String(Math.floor(note.time)));
    return url.href;
}

async function blobToDataURL(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return `data:${blob.type};base64,${btoa(binary)}`;
}

async function serializeImage({ imageBlob, ...fields }) {
    if (imageBlob) fields.imageUrl = await blobToDataURL(imageBlob);
    return fields;
}

async function serializeNote({ hasImage, contextFrames, ...entry }) {
    const note = await serializeImage(entry);
    if (contextFrames?.length) note.contextFrames = await Promise.all(contextFrames.map(serializeImage));
    note.timestampUrl = timestampUrl(note);
    return note;
}

export function needsSceneSync(note, receipt) {
    const previous = receipt?.updatedAt ?? receipt?.syncedAt ?? note.createdAt;
    return !receipt || (Boolean(note.userNote?.trim()) && note.updatedAt > previous);
}

function validateBackup(data) {
    if (!data || data.format !== FORMAT || data.schemaVersion !== 1 || !Array.isArray(data.notes)) fail('备份格式或版本不受支持');
    if (data.notes.length > MAX_NOTES) fail('单次导入不能超过 5000 张卡片');
    checkObject(data, '备份');
    let totalBytes = 0;
    const ids = new Set();
    return data.notes.map(input => {
        const required = ['id', 'seriesId', 'seriesTitle', 'epTitle', 'source', 'time', 'timeStr', 'userNote', 'tags', 'reviewState', 'createdAt', 'updatedAt'];
        if (!input || required.some(key => !Object.hasOwn(input, key))) fail('备份卡片缺少必要字段，请使用完整的 JSON 备份');
        for (const key of ['id', 'seriesId', 'seriesTitle', 'epTitle', 'timeStr', 'userNote', 'reviewState']) {
            if (typeof input[key] !== 'string') fail(`备份卡片的 ${key} 字段必须是文本`);
        }
        if (!Array.isArray(input.tags)) fail('备份卡片的标签必须是数组');
        for (const key of ['time', 'createdAt', 'updatedAt']) {
            if (typeof input[key] !== 'number') fail(`备份卡片的 ${key} 字段必须是数字`);
        }
        if (!input.source || typeof input.source !== 'object' || Array.isArray(input.source)) fail('备份卡片的视频来源格式无效');
        const entry = splitNote(input);
        const images = [entry.media, ...(entry.media?.contextFrames ?? [])].filter(Boolean);
        if (input.imageBlob !== undefined || images.some(image => image.imageBlob !== undefined)) {
            fail('JSON 备份必须使用图片 data URL，不能使用 Blob');
        }
        if (ids.has(entry.note.id)) fail(`备份包含重复卡片 ID：${entry.note.id}`);
        ids.add(entry.note.id);
        totalBytes += JSON.stringify(entry.note).length * 2;
        for (const image of images) {
            if (image.imageUrl) totalBytes += imageSize(image.imageUrl);
        }
        if (totalBytes > MAX_BACKUP_BYTES) fail('单次导入的数据不能超过 100 MiB');
        return entry;
    });
}

/** A local repository. Mutations resolve only after IndexedDB commits. */
export function createRepository(options = {}) {
    let idb;
    try { idb = Object.hasOwn(options, 'indexedDB') ? options.indexedDB : globalThis.indexedDB; } catch { idb = null; }
    let db = null;
    let opening = null;
    let readiness = null;
    let closed = false;

    function open() {
        if (closed) return Promise.reject(new Error('数据库已关闭'));
        if (db) return Promise.resolve(db);
        if (opening) return opening;
        opening = new Promise((resolve, reject) => {
            if (!idb) return reject(new Error('当前浏览器无法使用 IndexedDB，卡片尚未保存'));
            let request;
            let settled = false;
            let upgradeError;
            try { request = idb.open(DB_NAME, DB_VERSION); } catch (error) { reject(storageError(error, '无法打开本地数据库')); return; }
            request.onblocked = () => {
                settled = true;
                reject(new Error('数据库升级被其他 B 站标签页阻止，请关闭旧标签页后重试'));
            };
            request.onupgradeneeded = event => {
                const database = request.result;
                const tx = request.transaction;
                if (settled || closed) { tx.abort(); return; }
                try {
                    const notes = database.objectStoreNames.contains('notes') ? tx.objectStore('notes') : database.createObjectStore('notes', { keyPath: 'id' });
                    if (!notes.indexNames.contains('by_series')) notes.createIndex('by_series', 'seriesId');
                    if (!notes.indexNames.contains('by_created')) notes.createIndex('by_created', 'createdAt');
                    const media = database.objectStoreNames.contains('media') ? tx.objectStore('media') : database.createObjectStore('media', { keyPath: 'id' });
                    if (!database.objectStoreNames.contains('meta')) database.createObjectStore('meta', { keyPath: 'key' });
                    if (event.oldVersion > 0 && event.oldVersion < 2) {
                        const cursorRequest = notes.openCursor();
                        cursorRequest.onsuccess = () => {
                            const cursor = cursorRequest.result;
                            if (!cursor) return;
                            try {
                                const entry = splitNote(cursor.value, { legacy: true });
                                if (entry.media) media.put(entry.media);
                                cursor.update(entry.note);
                                cursor.continue();
                            } catch (error) { upgradeError = error; tx.abort(); }
                        };
                    }
                } catch (error) { upgradeError = error; tx.abort(); }
            };
            request.onerror = () => { settled = true; reject(storageError(upgradeError || request.error, '无法打开或升级本地数据库，原数据已保留')); };
            request.onsuccess = () => {
                if (settled || closed) { request.result.close(); if (closed) reject(new Error('数据库已关闭')); return; }
                db = request.result;
                const connection = db;
                const forgetConnection = () => {
                    if (db === connection) { db = null; opening = null; readiness = null; }
                };
                connection.onversionchange = () => { connection.close(); forgetConnection(); };
                connection.onclose = forgetConnection;
                resolve(db);
            };
        }).catch(error => { opening = null; throw error; });
        return opening;
    }

    async function transaction(stores, mode, work, label = '数据库操作失败') {
        const database = await open();
        return new Promise((resolve, reject) => {
            let tx;
            let result;
            let cause;
            try { tx = database.transaction(stores, mode); } catch (error) { reject(storageError(error, label)); return; }
            tx.oncomplete = () => resolve(result);
            tx.onerror = event => { cause ||= event.target?.error || tx.error; };
            tx.onabort = () => reject(storageError(cause || tx.error, label));
            const setResult = value => { result = value; };
            const abort = error => { cause = error; tx.abort(); };
            try { work(tx, setResult, abort); } catch (error) { abort(error); }
        });
    }

    async function readLegacySources({ strict = true } = {}) {
        const sources = [];
        try {
            if (typeof options.gmGet === 'function') sources.push(await options.gmGet(LEGACY_KEY, null));
        } catch (error) {
            if (strict) throw storageError(error, '无法读取历史卡片，原数据已保留');
        }
        try {
            let local = options.localStorage;
            if (local === undefined) local = globalThis.localStorage;
            if (local) sources.push(local.getItem(LEGACY_KEY));
        } catch (error) {
            if (strict) throw storageError(error, '无法读取历史卡片，原数据已保留');
        }
        return sources;
    }

    async function hasStoredNotes() {
        const sources = await readLegacySources({ strict: false });
        const hasLegacyNotes = sources.some(raw => {
            try {
                const map = typeof raw === 'string' ? JSON.parse(raw) : raw;
                return Object.values(map ?? {}).some(notes => Array.isArray(notes) && notes.length > 0);
            } catch { return false; }
        });
        if (!idb) return hasLegacyNotes;
        let databases;
        try { databases = await idb.databases?.(); } catch { /* The read-only probe below also works without a database list. */ }
        if (databases && !databases.some(database => database.name === DB_NAME)) return hasLegacyNotes;

        // Probe existing data without upgrading the schema or importing the legacy backup.
        return new Promise((resolve, reject) => {
            const request = idb.open(DB_NAME);
            let missing = false;
            request.onupgradeneeded = () => { missing = true; request.transaction.abort(); };
            request.onerror = () => {
                if (missing) resolve(hasLegacyNotes);
                else reject(storageError(request.error, '无法检查历史卡片'));
            };
            request.onsuccess = () => {
                const database = request.result;
                const stores = ['notes', 'meta'].filter(name => database.objectStoreNames.contains(name));
                if (!stores.length) { database.close(); resolve(hasLegacyNotes); return; }
                const tx = database.transaction(stores, 'readonly');
                let count = 0, migrated = false;
                tx.oncomplete = () => { database.close(); resolve(count > 0 || (hasLegacyNotes && !migrated)); };
                tx.onabort = () => { database.close(); reject(storageError(tx.error, '无法检查历史卡片')); };
                if (stores.includes('notes')) {
                    const countRequest = tx.objectStore('notes').count();
                    countRequest.onsuccess = () => { count = countRequest.result; };
                }
                if (hasLegacyNotes && stores.includes('meta')) {
                    const marker = tx.objectStore('meta').getKey(MIGRATION_KEY);
                    marker.onsuccess = () => { migrated = marker.result !== undefined; };
                }
            };
        });
    }

    async function migrateLegacy() {
        const alreadyDone = await transaction(['meta'], 'readonly', (tx, set) => {
            const request = tx.objectStore('meta').get(MIGRATION_KEY);
            request.onsuccess = () => set(Boolean(request.result));
        });
        if (alreadyDone) return;
        const sources = await readLegacySources();
        const entries = new Map();
        for (const raw of sources) {
            if (!raw) continue;
            let map;
            try { map = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { fail('历史卡片格式损坏，原数据已保留'); }
            checkObject(map, '历史卡片');
            if (!map || typeof map !== 'object' || Array.isArray(map)) fail('历史卡片格式损坏，原数据已保留');
            for (const [seriesId, notes] of Object.entries(map)) {
                if (!Array.isArray(notes)) fail('历史剧集卡片必须是数组，原数据已保留');
                for (const input of notes) {
                    const entry = splitNote(input, { legacy: true, seriesId });
                    const prior = entries.get(entry.note.id);
                    if (!prior || prior.note.updatedAt < entry.note.updatedAt) entries.set(entry.note.id, entry);
                }
            }
        }
        await transaction(['notes', 'media', 'meta'], 'readwrite', (tx) => {
            const notes = tx.objectStore('notes');
            const media = tx.objectStore('media');
            const meta = tx.objectStore('meta');
            const marker = meta.get(MIGRATION_KEY);
            marker.onsuccess = () => {
                if (marker.result) return;
                for (const entry of entries.values()) {
                    const existing = notes.getKey(entry.note.id);
                    existing.onsuccess = () => {
                        if (existing.result !== undefined) return;
                        notes.add(entry.note);
                        if (entry.media) media.add(entry.media);
                    };
                }
                meta.put({ key: MIGRATION_KEY, completedAt: Date.now() });
            };
        }, '历史卡片迁移失败，原数据已保留');
        // Keep legacy copies as an extra backup. The committed marker prevents re-import.
    }

    function ready() {
        if (closed) return Promise.reject(new Error('数据库已关闭'));
        if (!readiness) readiness = open().then(migrateLegacy).catch(error => { readiness = null; throw error; });
        return readiness;
    }

    async function list({ seriesId = null, sourceId = null, query = '', offset = 0, limit = 30 } = {}) {
        const matches = filterNotes(seriesId, sourceId, query);
        if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) fail('分页参数无效，单页最多 500 张卡片');
        await ready();
        return transaction(['notes'], 'readonly', (tx, set) => {
            const page = [];
            let total = 0;
            const request = tx.objectStore('notes').index('by_created').openCursor(null, 'prev');
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) { set({ notes: page, total }); return; }
                const note = cursor.value;
                if (matches(note)) {
                    if (total >= offset && page.length < limit) page.push(note);
                    total++;
                }
                cursor.continue();
            };
        });
    }

    async function get(id) {
        await ready();
        return transaction(['notes', 'media'], 'readonly', (tx, set) => {
            const request = tx.objectStore('notes').get(id);
            request.onsuccess = () => {
                if (!request.result) { set(null); return; }
                const image = tx.objectStore('media').get(id);
                image.onsuccess = () => {
                    const { id: ignored, ...fields } = image.result || {};
                    set({ ...request.result, ...fields });
                };
            };
        });
    }

    async function save(input) {
        const entry = splitNote(input);
        await ready();
        return transaction(['notes', 'media'], 'readwrite', (tx, set) => {
            tx.objectStore('notes').put(entry.note);
            if (entry.media) tx.objectStore('media').put(entry.media);
            else tx.objectStore('media').delete(entry.note.id);
            const { id: ignored, ...fields } = entry.media || {};
            set({ ...entry.note, ...fields });
        }, '保存卡片失败');
    }

    /** Read, change and write one card in a single transaction. */
    function applyPatch(tx, id, patch, set, abort) {
        const notes = tx.objectStore('notes');
        const media = tx.objectStore('media');
        const request = notes.get(id);
        request.onsuccess = () => {
            if (!request.result) { abort(new Error('卡片不存在，可能已被删除')); return; }
            const image = media.get(id);
            image.onsuccess = () => {
                try {
                    const { id: ignored, ...oldImage } = image.result || {};
                    const replacingImage = Object.hasOwn(patch, 'imageBlob') || Object.hasOwn(patch, 'imageUrl');
                    if (replacingImage) {
                        delete oldImage.imageBlob;
                        delete oldImage.imageUrl;
                    }
                    const previous = request.result;
                    const updatedAt = Math.min(Number.MAX_SAFE_INTEGER, Math.max(Date.now(), previous.updatedAt + 1));
                    const entry = splitNote({ ...previous, ...oldImage, ...patch, id, updatedAt });
                    notes.put(entry.note);
                    if (entry.media) media.put(entry.media);
                    else media.delete(id);
                    const { id: ignoredAgain, ...newImage } = entry.media || {};
                    set({ ...entry.note, ...newImage });
                } catch (error) { abort(error); }
            };
        };
    }

    async function update(id, patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('卡片修改内容无效');
        checkObject(patch, '卡片修改');
        if (patch.id !== undefined && patch.id !== id) fail('不能修改卡片 ID');
        patch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
        await ready();
        return transaction(['notes', 'media'], 'readwrite', (tx, set, abort) => applyPatch(tx, id, patch, set, abort), '修改卡片失败');
    }

    async function remove(id) {
        await ready();
        return transaction(['notes', 'media'], 'readwrite', (tx, set) => {
            const notes = tx.objectStore('notes');
            const media = tx.objectStore('media');
            const request = notes.get(id);
            request.onsuccess = () => {
                if (!request.result) { set(null); return; }
                const image = media.get(id);
                image.onsuccess = () => {
                    const { id: ignored, ...fields } = image.result || {};
                    notes.delete(id);
                    media.delete(id);
                    set({ ...request.result, ...fields });
                };
            };
        }, '删除卡片失败');
    }

    async function restore(input) {
        const entry = splitNote(input);
        await ready();
        return transaction(['notes', 'media'], 'readwrite', (tx, set, abort) => {
            const notes = tx.objectStore('notes');
            const request = notes.getKey(entry.note.id);
            request.onsuccess = () => {
                if (request.result !== undefined) { abort(new Error('同 ID 卡片已存在，无法覆盖恢复')); return; }
                notes.add(entry.note);
                if (entry.media) tx.objectStore('media').add(entry.media);
                const { id: ignored, ...fields } = entry.media || {};
                set({ ...entry.note, ...fields });
            };
        }, '恢复卡片失败');
    }

    async function count(seriesId = null, sourceId = null) {
        const matches = filterNotes(seriesId, sourceId, '');
        await ready();
        return transaction(['notes'], 'readonly', (tx, set) => {
            const notes = tx.objectStore('notes');
            if (sourceId === null) {
                const request = seriesId === null ? notes.count() : notes.index('by_series').count(seriesId);
                request.onsuccess = () => set(request.result);
                return;
            }
            let total = 0;
            const request = (seriesId === null ? notes : notes.index('by_series')).openCursor(seriesId);
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) { set(total); return; }
                if (matches(cursor.value)) total++;
                cursor.continue();
            };
        });
    }

    async function getSyncReceipt(scope, id) {
        await ready();
        return transaction(['meta'], 'readonly', (tx, set) => {
            const request = tx.objectStore('meta').get(`scene-sync:${scope}:${id}`);
            request.onsuccess = () => set(request.result?.value === true ? true : request.result);
        });
    }

    async function listPendingSync(scope) {
        await ready();
        return transaction(['notes', 'meta'], 'readonly', (tx, set) => {
            const pending = [];
            set(pending);
            const meta = tx.objectStore('meta');
            const request = tx.objectStore('notes').index('by_created').openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const receipt = meta.get(`scene-sync:${scope}:${cursor.primaryKey}`);
                receipt.onsuccess = () => {
                    if (needsSceneSync(cursor.value, receipt.result)) pending.push(cursor.primaryKey);
                    cursor.continue();
                };
            };
        });
    }

    async function markSynced(scope, id, updatedAt) {
        await ready();
        return transaction(['meta'], 'readwrite', tx => {
            const meta = tx.objectStore('meta');
            const key = `scene-sync:${scope}:${id}`;
            const request = meta.get(key);
            request.onsuccess = () => {
                const previous = request.result?.updatedAt ?? request.result?.syncedAt;
                if (previous === undefined || updatedAt >= previous) meta.put({ key, updatedAt });
            };
        });
    }

    async function syncNote(id) {
        const entry = await get(id);
        if (!entry) return null;
        return serializeNote(entry);
    }

    async function exportBackup({ seriesId = null, sourceId = null, query = '', includeImages = true } = {}) {
        const matches = filterNotes(seriesId, sourceId, query);
        await ready();
        const entries = await transaction(includeImages ? ['notes', 'media'] : ['notes'], 'readonly', (tx, set) => {
            const result = [];
            const request = tx.objectStore('notes').openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) { set(result); return; }
                const note = cursor.value;
                if (!matches(note)) { cursor.continue(); return; }
                if (!includeImages) { result.push(note); cursor.continue(); return; }
                const image = tx.objectStore('media').get(cursor.key);
                image.onsuccess = () => {
                    const { id: ignored, ...fields } = image.result || {};
                    result.push({ ...note, ...fields });
                    cursor.continue();
                };
            };
        });
        const notes = [];
        for (const entry of entries) notes.push(await serializeNote(entry));
        return { format: FORMAT, schemaVersion: 1, exportedAt: new Date().toISOString(), notes };
    }

    async function previewImport(data) {
        const entries = validateBackup(data);
        await ready();
        return transaction(['notes'], 'readonly', (tx, set) => {
            const result = { total: entries.length, existing: 0, newCount: entries.length };
            set(result);
            for (const entry of entries) {
                const request = tx.objectStore('notes').getKey(entry.note.id);
                request.onsuccess = () => { if (request.result !== undefined) { result.existing++; result.newCount--; } };
            }
        });
    }

    async function importBackup(data) {
        const entries = validateBackup(data);
        await ready();
        return transaction(['notes', 'media'], 'readwrite', (tx, set) => {
            const result = { imported: 0, skipped: 0 };
            set(result);
            const notes = tx.objectStore('notes');
            for (const entry of entries) {
                const request = notes.getKey(entry.note.id);
                request.onsuccess = () => {
                    if (request.result !== undefined) { result.skipped++; return; }
                    notes.add(entry.note);
                    if (entry.media) tx.objectStore('media').add(entry.media);
                    result.imported++;
                };
            }
        }, '导入备份失败，未完成的修改已撤销');
    }

    function close() { closed = true; db?.close(); db = null; }
    return { ready, hasStoredNotes, list, get, save, update, remove, restore, count, exportBackup, previewImport, importBackup, close,
        getSyncReceipt, listPendingSync, markSynced, syncNote };
}
