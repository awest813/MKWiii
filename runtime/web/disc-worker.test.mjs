import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('./product/disc-worker.mjs', import.meta.url), 'utf8');
const importLine = "import { openDiscImage } from './disc-image.mjs';";
assert.ok(source.startsWith(importLine));

function workerFixture(overrides = {}) {
    const context = vm.createContext({ URL, Blob, self: {
        registration: { scope: 'https://fixture.invalid/launcher/' }, addEventListener() {},
    }, ...overrides });
    const evaluate = expression => vm.runInContext(expression, context);
    evaluate(source.slice(importLine.length));
    return { context, evaluate };
}

test('isolation recovery only adds missing headers to opted-in game documents and the runtime worker', async () => {
    const scope = 'https://fixture.invalid/launcher/';
    let handle;
    workerFixture({
        self: { registration: { scope }, addEventListener(name, callback) { if (name === 'fetch') handle = callback; } },
        Response, Headers, fetch: async () => {
            const response = new Response('launcher', { headers: { 'Cross-Origin-Embedder-Policy': 'credentialless' } });
            Object.defineProperty(response, 'type', { value: 'basic' });
            return response;
        },
    });
    function dispatch(resource, mode = 'navigate', destination = 'document') {
        let reply;
        handle({ request: { url: new URL(resource, scope).href, method: 'GET', mode, destination },
            respondWith(value) { reply = value; } });
        return reply;
    }
    for (const file of ['index.html', 'other.html?mkw-isolate=1', '../index.html?mkw-isolate=1',
        'https://other.invalid/launcher/index.html?mkw-isolate=1']) assert.equal(dispatch(file), undefined);
    for (const file of ['?mkw-isolate=1', 'index.html?mkw-isolate=1', 'WiiCompiled.html?mkw-isolate=1']) {
        const response = await dispatch(file);
        assert.equal(response.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
        assert.equal(response.headers.get('Cross-Origin-Embedder-Policy'), 'credentialless');
        assert.equal(await response.text(), 'launcher');
    }
    assert.equal((await dispatch('WiiCompiled.js', 'same-origin', 'worker')).headers.has('Cross-Origin-Opener-Policy'), false);
});

test('disc reads answer ranges exactly, including for empty files', async () => {
    const { context, evaluate } = workerFixture({
        Response, self: { registration: { scope: 'https://fixture.invalid/launcher/' }, addEventListener() {},
            clients: { get: async () => ({ url: 'https://fixture.invalid/launcher/WiiCompiled.html?localDisc=token' }) } },
    });
    const bytes = Uint8Array.from({ length: 100 }, (_, index) => index);
    const files = [{ url: '/__mkw/disc/data', size: 100, discOffset: 0 }, { url: '/__mkw/disc/empty', size: 0, discOffset: 100 }];
    context.mounted = { files, byUrl: new Map(files.map(file => [file.url, file])),
        disc: { read: async (file, start, count) => bytes.slice(start, start + count) } };
    evaluate('session = async () => mounted');
    const request = (pathname, range, method = 'GET') => evaluate('serve')({ clientId: 'game',
        request: { method, headers: new Headers(range === undefined ? {} : { Range: range }) } }, pathname);
    const whole = await request('/__mkw/disc/data');
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.has('Content-Range'), false);
    assert.equal((await whole.arrayBuffer()).byteLength, 100);
    const partial = await request('/__mkw/disc/data', 'bytes=10-19');
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Range'), 'bytes 10-19/100');
    assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), bytes.slice(10, 20));
    assert.equal((await request('/__mkw/disc/data', 'bytes=-5')).headers.get('Content-Range'), 'bytes 95-99/100');
    const unsatisfiable = await request('/__mkw/disc/data', 'bytes=100-');
    assert.equal(unsatisfiable.status, 416);
    assert.equal(unsatisfiable.headers.get('Content-Range'), 'bytes */100');
    for (const range of [undefined, 'bytes=0-']) {
        const empty = await request('/__mkw/disc/empty', range);
        assert.equal(empty.status, 200);
        assert.equal(empty.headers.has('Content-Range'), false);
        assert.equal(empty.headers.get('Content-Length'), '0');
    }
    assert.equal((await request('/__mkw/disc/missing')).status, 404);
    assert.equal((await request('/__mkw/disc/data', undefined, 'POST')).status, 405);
});

test('mount starts hosted bootstrap loading alongside ISO validation and reports an invalid ISO promptly', async () => {
    let provideAssets, rejectAssets, verifyDisc, rejectDisc;
    const started = [];
    const { context, evaluate } = workerFixture({
        openDiscImage: () => {
            started.push('disc');
            return new Promise((resolve, reject) => { verifyDisc = resolve; rejectDisc = reject; });
        },
    });
    context.fetchBootstrap = () => {
        started.push('bootstrap');
        return new Promise((resolve, reject) => { provideAssets = resolve; rejectAssets = reject; });
    };
    evaluate('assets = fetchBootstrap');
    const initial = evaluate('mount(null, () => {})');
    assert.deepEqual(started, ['bootstrap', 'disc']);
    rejectDisc(new Error('invalid ISO'));
    await assert.rejects(initial, /invalid ISO/);
    rejectAssets(new Error('host offline'));

    const second = evaluate('mount(null, () => {})');
    rejectAssets(new Error('host offline'));
    verifyDisc({ files: [] });
    await assert.rejects(second, /host offline/);

    const third = evaluate('mount(null, () => {})');
    verifyDisc({ files: [{ url: '/__mkw/disc/file' }] });
    provideAssets([{ url: '/__mkw/bootstrap/file' }]);
    const mounted = await third;
    assert.equal(mounted.files.length, 2);
    assert.equal(mounted.byUrl.get('/__mkw/bootstrap/file'), mounted.files[1]);
});

test('the disc worker keeps at most four recovered sessions and shares a pending recovery', async () => {
    const { context, evaluate } = workerFixture();
    const recovered = [];
    context.recovery = async token => { recovered.push(token); return token; };
    evaluate('recover = recovery');
    const tokens = [1, 2, 3, 4, 5].map(id => id.toString().padStart(36, '0'));
    const resume = token => evaluate(`session(${JSON.stringify(token)})`);
    await Promise.all([resume(tokens[0]), resume(tokens[0])]);
    for (const token of tokens.slice(1)) assert.equal(await resume(token), token);
    assert.deepEqual(recovered, tokens);
    assert.equal(evaluate('sessions.size'), 4);
    assert.equal(await resume(tokens[0]), tokens[0]);
    assert.deepEqual(recovered, [...tokens, tokens[0]]);
});

test('a late recovery failure preserves the replacement session', async () => {
    const { context, evaluate } = workerFixture();
    let fail;
    const token = '123456789012345678901234567890123456';
    context.pending = new Promise((_, reject) => { fail = reject; });
    context.token = token;
    evaluate('recover = () => pending');
    const request = evaluate('session(token)');
    evaluate('rememberSession(token, Promise.resolve("replacement"))');
    fail(new Error('old session failed'));
    await assert.rejects(request, /old session failed/);
    assert.equal(await evaluate('session(token)'), 'replacement');
});

test('failed recovery closes its channel and clears its timer before retrying', async () => {
    const owner = { url: 'https://fixture.invalid/launcher/index.html' };
    let closed = 0;
    let latestChannel;
    const timers = new Set();
    const { evaluate } = workerFixture({
        self: { registration: { scope: 'https://fixture.invalid/launcher/' }, addEventListener() {},
            clients: { get: async () => owner } },
        MessageChannel: class {
            port1 = { close() { closed++; } };
            port2 = { close() { closed++; } };
            constructor() { latestChannel = this; }
        },
        setTimeout() { const timer = Symbol(); timers.add(timer); return timer; },
        clearTimeout(timer) { assert.ok(timers.delete(timer)); },
    });
    evaluate('ownerRecord = async () => "owner"');
    owner.postMessage = () => { throw new Error('owner disappeared'); };
    await assert.rejects(evaluate('session("123456789012345678901234567890123456")'), /owner disappeared/);
    assert.equal(closed, 2);
    assert.equal(timers.size, 0);
    assert.equal(evaluate('sessions.size'), 0);
    const selected = new Blob([new Uint8Array([1])]);
    owner.postMessage = () => latestChannel.port1.onmessage({ data: { file: selected } });
    evaluate('mount = async file => file');
    assert.equal(await evaluate('session("123456789012345678901234567890123456")'), selected);
    assert.equal(closed, 3);
    assert.equal(timers.size, 0);
});
