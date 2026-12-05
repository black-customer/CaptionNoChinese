import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { createSync, normalizeSyncBase, parseSyncCode } from '../src/sync.js';
import { createRepository } from '../src/storage.js';

test('only the two explicit HTTP loopback hosts are accepted', () => {
    assert.equal(normalizeSyncBase('http://localhost:8765/'), 'http://localhost:8765');
    for (const value of ['https://localhost:8765', 'http://127.1:8765', 'http://localhost.evil',
        'http://localhost:8765/path', 'http://localhost@evil', 'http://127.0.0.1:65536',
        'http://[::1]:8765']) assert.throws(() => normalizeSyncBase(value));
});

test('pairing codes accept a bare token or a loopback address and token only', () => {
    assert.deepEqual(parseSyncCode(' HTTP://LOCALHOST:8082#pair_ABC-123 '),
        { base: 'http://localhost:8082', token: 'pair_ABC-123' });
    assert.deepEqual(parseSyncCode('pair_ABC-123', 'http://127.0.0.1:8768/'),
        { base: 'http://127.0.0.1:8768', token: 'pair_ABC-123' });
    for (const value of ['http://remote.example#secret', 'http://localhost@remote.example#secret',
        'http://localhost:8082/path#secret', 'http://localhost:8082#', 'http://localhost:8082#two#tokens',
        'http://localhost:8082#abc?xyz', '', 'a'.repeat(129)]) assert.throws(() => parseSyncCode(value));
});

test('GM4 promise responses and rejections settle privileged requests without callbacks', async () => {
    const history = [];
    let online = true;
    const sync = createSync({
        read: () => ({ base: 'http://localhost:8082', token: 'paired' }),
        request: async options => {
            history.push(options);
            if (!online) throw new Error('extension request failed');
            return { status: 200, finalUrl: options.url, responseText: '{"ok":true}' };
        },
    });
    await sync.ping();
    assert.equal(history[0].redirect, 'error');
    assert.equal(history[0].anonymous, true);
    online = false;
    await assert.rejects(sync.ping(), /请先启动 Fluent/);
});

test('incremental delivery persists only acknowledged notes and blocks redirects', async () => {
    const sent = [], marks = new Set();
    let fail = true;
    const repo = {
        getSyncReceipt: async (scope, id) => marks.has(scope + id),
        get: async id => ({ id, userNote: '' }),
        markSynced: async (scope, id) => marks.add(scope + id),
        syncNote: async id => ({ id, time: 4 }),
    };
    const sync = createSync({ repo, read: () => ({ base: 'http://127.0.0.1:8765', token: 'paired' }),
        request(options) {
            sent.push(options);
            if (options.method === 'GET') {
                options.onload({ status: 200, responseText: '{"ok":true}', finalUrl: options.url });
                return;
            }
            if (JSON.parse(options.data).notes[0].id === 'b' && fail) {
                options.onerror();
                return;
            }
            options.onload({ status: 200, responseText: '{"imported":1,"duplicates":0}',
                finalUrl: options.url });
        },
    });
    await sync.ping();
    await assert.rejects(sync.push(['a', 'b']), /连接/);
    fail = false;
    assert.deepEqual(await sync.push(['a', 'b', 'b']), { imported: 1, updated: 0, skipped: 1 });
    assert.equal(sent.length, 4);
    for (const options of sent) {
        assert.equal(options.headers['X-Scene-Sync-Token'], 'paired');
        assert.equal(options.redirect, 'error');
        assert.equal(options.anonymous, true);
    }
});

test('a different final URL may not be acknowledged', async () => {
    const sync = createSync({ read: () => ({ base: 'http://localhost:8765', token: 'paired' }),
        request: options => options.onload({ status: 200, responseText: '{"ok":true}',
            finalUrl: 'https://attacker.test' }),
    });
    await assert.rejects(sync.ping(), /响应/);
});


test('manual sync sends edited notes from current and legacy receipts only once', async () => {
    const sent = [];
    let desktopUpdated = false;
    const notes = new Map([
        ['old-boolean', { id: 'old-boolean', userNote: '补记一', createdAt: 1, updatedAt: 4 }],
        ['old-timestamp', { id: 'old-timestamp', userNote: '补记二', createdAt: 1, updatedAt: 4 }],
        ['fresh', { id: 'fresh', userNote: '补记三', createdAt: 1, updatedAt: 4 }],
        ['unchanged', { id: 'unchanged', userNote: '', createdAt: 1, updatedAt: 1 }],
    ]);
    const receipts = new Map([
        ['old-boolean', true], ['old-timestamp', { syncedAt: 2 }],
        ['fresh', { updatedAt: 2 }], ['unchanged', true],
    ]);
    const repo = {
        getSyncReceipt: async (_, id) => receipts.get(id),
        get: async id => notes.get(id),
        syncNote: async id => notes.get(id),
        markSynced: async (_, id, updatedAt) => receipts.set(id, { updatedAt }),
    };
    const sync = createSync({ repo, read: () => ({ base: 'http://127.0.0.1:8765', token: 'paired' }),
        request(options) {
            sent.push(JSON.parse(options.data).notes[0].userNote);
            options.onload({ status: 200, finalUrl: options.url,
                responseText: desktopUpdated ? '{"imported":0,"duplicates":0,"updated":1}'
                    : '{"imported":0,"duplicates":1}' });
        },
    });
    const ids = [...notes.keys()];
    await assert.rejects(sync.push(ids), /更新桌面/);
    desktopUpdated = true;
    assert.equal((await sync.push(ids)).updated, 3);
    assert.equal((await sync.push(ids)).skipped, 4);
    assert.deepEqual(sent, ['补记一', '补记一', '补记二', '补记三']);
});

test('catch-up probes only when needed and resumes from committed receipts after reconnection', async t => {
    const repo = createRepository({ indexedDB: new IDBFactory(), localStorage: null });
    t.after(() => repo.close());
    const pairing = { base: 'http://localhost:8082', token: 'paired', auto: true };
    const calls = [];
    let connection = 'offline';
    const sync = createSync({ repo, read: () => pairing,
        request(options) {
            const id = options.data && JSON.parse(options.data).notes[0].id;
            calls.push(id ?? 'ping');
            const respond = body => options.onload({ status: 200, responseText: JSON.stringify(body), finalUrl: options.url });
            if (!id) {
                assert.equal(options.timeout, 2000);
                if (connection === 'offline') options.ontimeout();
                else respond({ ok: true, app: 'fluent', protocol: 2 });
            } else if (id === 'b' && connection === 'unstable') options.onerror();
            else respond(id === 'b' ? { imported: 0, updated: 0, duplicates: 1 } : { imported: 1, updated: 0, duplicates: 0 });
        },
    });
    await sync.syncPending();
    assert.deepEqual(calls, []);
    await repo.save({ id: 'a', seriesId: 's', createdAt: 1 });
    await repo.save({ id: 'b', seriesId: 's', createdAt: 2 });
    await Promise.all([sync.syncPending(), sync.syncPending()]);
    assert.deepEqual(calls, ['ping']);
    assert.equal((await sync.status()).pending, 2);

    connection = 'unstable';
    await sync.syncPending();
    assert.deepEqual(calls, ['ping', 'ping', 'a', 'b']);
    assert.equal((await sync.status()).pending, 1);

    connection = 'online';
    await sync.syncPending();
    await sync.syncPending();
    assert.deepEqual(calls, ['ping', 'ping', 'a', 'b', 'ping', 'b']);
    assert.deepEqual(await sync.status(), { href: 'http://localhost:8082/bridge?tab=scenes', pending: 0 });
    await repo.update('a', { userNote: '补记' });
    assert.equal((await sync.status()).pending, 1);
    pairing.auto = false;
    await sync.syncPending();
    assert.equal(calls.length, 6);
    pairing.token = 'new-pairing';
    assert.equal((await sync.status()).pending, 2);
});

test('turning off Fluent during a probe stops queued sends and hides sync status', async () => {
    let enabled = true;
    const started = Promise.withResolvers();
    const finishProbe = Promise.withResolvers();
    const sent = [];
    const sync = createSync({
        enabled: () => enabled,
        read: () => ({ base: 'http://localhost:8082', token: 'paired', auto: true }),
        repo: {
            listPendingSync: async () => ['note'],
            getSyncReceipt: async () => null,
            syncNote: async id => ({ id }),
        },
        async request({ method, url }) {
            sent.push(method);
            started.resolve();
            await finishProbe.promise;
            return { status: 200, finalUrl: url, responseText: '{"ok":true}' };
        },
    });
    const catchingUp = sync.syncPending();
    await started.promise;
    enabled = false;
    finishProbe.resolve();
    await catchingUp;
    await sync.syncPending();
    await assert.rejects(sync.push(['note']), /同步已关闭/);
    assert.equal(await sync.status(), null);
    assert.deepEqual(sent, ['GET']);
});
