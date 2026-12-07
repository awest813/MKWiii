import { openDiscImage } from './disc-image.mjs';

const sessions = new Map(), staticBytes = new Map();
const tokenPattern = /^[a-f0-9-]{36}$/;
const scope = new URL(self.registration.scope);
const isolated = { 'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
let assetsPromise, ownersDatabase;
async function ownerRecord(operation, token, value) {
    ownersDatabase ??= new Promise((resolve, reject) => {
        const request = indexedDB.open(`mkw-disc-owners:${scope.pathname}`, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('owners');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    }).catch(error => { ownersDatabase = undefined; throw error; });
    const db = await ownersDatabase;
    return new Promise((resolve, reject) => {
        const transaction = db.transaction('owners', operation === 'get' ? 'readonly' : 'readwrite');
        const store = transaction.objectStore('owners');
        const request = operation === 'get' ? store.get(token) : store.put(value, token);
        let result;
        request.onsuccess = () => { result = request.result; };
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('Disc session storage failed.'));
    });
}
function assets() {
    return assetsPromise ??= fetch(new URL('assets/manifest.json', scope), { cache: 'no-cache' }).then(async response => {
        if (!response.ok) throw new Error('The hosted bootstrap files are missing.');
        const manifest = await response.json();
        if (manifest.version !== 1 || !Array.isArray(manifest.files)) throw new Error('Invalid bootstrap manifest.');
        for (const file of manifest.files) {
            const url = new URL(file.asset, scope);
            if (!file.path?.startsWith('/wiicompiled/') || !file.url?.startsWith('/__mkw/') ||
                !file.asset?.startsWith('assets/') || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname) ||
                !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 8 * 1024 * 1024)
                throw new Error('Invalid bootstrap file.');
        }
        return manifest.files;
    }).catch(error => { assetsPromise = undefined; throw error; });
}
async function mount(file, progress) {
    // Reuse the hosted manifest request across selections. Report disc validation
    // failures immediately even if the hosting response is still pending.
    const hosted = assets();
    void hosted.catch(() => {});
    const disc = await openDiscImage(file, { progress });
    const files = [...disc.files, ...await hosted];
    return { disc, files, byUrl: new Map(files.map(file => [file.url, file])) };
}
async function recover(token) {
    // Client.url may retain its original navigation URL after replaceState.
    // Persist only the owner's opaque client ID, never the File or disc data.
    const ownerId = await ownerRecord('get', token);
    const owner = ownerId ? await self.clients.get(ownerId) : null;
    if (!owner || new URL(owner.url).origin !== scope.origin || !new URL(owner.url).pathname.startsWith(scope.pathname))
        throw new Error('Choose your disc image again in the launcher.');
    const file = await new Promise((resolve, reject) => {
        const channel = new MessageChannel();
        const finish = (error, file) => {
            clearTimeout(timer);
            channel.port1.onmessage = channel.port1.onmessageerror = null;
            channel.port1.close();
            if (error) reject(error);
            else resolve(file);
        };
        const timer = setTimeout(() => finish(new Error('The launcher did not provide its disc image.')), 10000);
        channel.port1.onmessage = event => {
            if (event.data?.file instanceof Blob) finish(null, event.data.file);
            else finish(new Error('Choose your disc image again in the launcher.'));
        };
        channel.port1.onmessageerror = () => finish(new Error('Choose your disc image again in the launcher.'));
        try {
            owner.postMessage({ type: 'mkw-request-disc', token }, [channel.port2]);
        } catch (error) {
            channel.port2.close();
            finish(error);
        }
    });
    return mount(file, () => {});
}
function rememberSession(token, pending) {
    sessions.delete(token);
    sessions.set(token, pending);
    while (sessions.size > 4) sessions.delete(sessions.keys().next().value);
    return pending;
}
function forgetSession(token, pending) {
    if (sessions.get(token) === pending) sessions.delete(token);
}
function session(token) {
    if (!tokenPattern.test(token ?? '')) throw new Error('No local disc image is selected.');
    const pending = rememberSession(token, sessions.get(token) ?? recover(token));
    return pending.catch(error => { forgetSession(token, pending); throw error; });
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
    if (event.data?.type !== 'mkw-mount-disc' || !event.ports[0]) return;
    const { token, file } = event.data, port = event.ports[0];
    let pending;
    event.waitUntil((async () => {
        if (!event.source?.url || new URL(event.source.url).origin !== scope.origin ||
            !new URL(event.source.url).pathname.startsWith(scope.pathname) ||
            !tokenPattern.test(token ?? '') || !(file instanceof Blob)) throw new Error('Invalid local disc selection.');
        pending = rememberSession(token, mount(file, message => port.postMessage({ type: 'progress', message })));
        const mounted = await pending;
        await ownerRecord('put', token, event.source.id);
        port.postMessage({ type: 'ready', gameId: mounted.disc.gameId, files: mounted.files.length });
    })().catch(error => { forgetSession(token, pending); port.postMessage({ type: 'error', message: error.message }); }));
});
function range(header, size) {
    if (!header) return size <= 16 * 1024 * 1024 ? [0, size - 1] : null;
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!match || (!match[1] && !match[2])) return null;
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < size ? [start, end] : null;
}
async function serve(event, pathname) {
    if (!['GET', 'HEAD'].includes(event.request.method)) return new Response(null, { status: 405, headers: isolated });
    const client = await self.clients.get(event.clientId);
    if (!client || new URL(client.url).origin !== scope.origin) throw new Error('Local disc access needs an active game page.');
    const token = new URL(client.url).searchParams.get('localDisc');
    const mounted = await session(token);
    if (pathname === '/__mkw/manifest.json') return Response.json({ version: 1, files: mounted.files }, { headers: isolated });
    const file = mounted.byUrl.get(pathname);
    if (!file) return new Response(null, { status: 404, headers: isolated });
    // An empty file has no satisfiable byte range, so answer any Range request with the whole (empty) body.
    const rangeHeader = file.size ? event.request.headers.get('Range') : null;
    const selected = range(rangeHeader, file.size);
    if (!selected) return new Response(null, { status: 416, headers: { ...isolated, 'Content-Range': `bytes */${file.size}` } });
    const [start, end] = selected, count = end - start + 1;
    const headers = { ...isolated, 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': String(count) };
    const partial = Boolean(rangeHeader);
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
    if (event.request.method === 'HEAD') return new Response(null, { status: partial ? 206 : 200, headers });
    let bytes;
    if (file.discOffset !== undefined) bytes = await mounted.disc.read(file, start, count);
    else {
        let pending = staticBytes.get(file.asset);
        if (!pending) {
            // Static hosts need not support HTTP ranges. These bootstrap files
            // are small; fetch whole, then provide the game's exact 206 range.
            pending = fetch(new URL(file.asset, scope)).then(async response => {
                if (!response.ok) throw new Error(`Missing bootstrap file: ${file.asset}`);
                const data = new Uint8Array(await response.arrayBuffer());
                if (data.length !== file.size) throw new Error('Truncated bootstrap file.');
                return data;
            });
            staticBytes.set(file.asset, pending);
        }
        try { bytes = (await pending).slice(start, end + 1); }
        catch (error) { staticBytes.delete(file.asset); throw error; }
    }
    return new Response(bytes, { status: partial ? 206 : 200, headers });
}
self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (url.origin === scope.origin && url.pathname.startsWith(scope.pathname) && event.request.method === 'GET') {
        const file = url.pathname.slice(scope.pathname.length);
        const document = event.request.mode === 'navigate' && url.searchParams.get('mkw-isolate') === '1' &&
            ['', 'index.html', 'WiiCompiled.html'].includes(file);
        const runtimeWorker = event.request.destination === 'worker' && file === 'WiiCompiled.js';
        if (document || runtimeWorker) {
            event.respondWith((async () => {
                const response = await fetch(event.request);
                if (!response.ok || response.type !== 'basic' || response.redirected) return response;
                const headers = new Headers(response.headers);
                if (!headers.has('Cross-Origin-Embedder-Policy')) headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
                if (document && !headers.has('Cross-Origin-Opener-Policy')) headers.set('Cross-Origin-Opener-Policy', 'same-origin');
                return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
            })());
            return;
        }
    }
    if (url.origin === scope.origin && url.pathname.startsWith(scope.pathname) &&
        /^wasm\/runtime-[a-f0-9]{64}\.wasm$/.test(url.pathname.slice(scope.pathname.length))) {
        // Return the stored Response unchanged to preserve compiled-code cache
        // metadata. Never synthesize or cache responses for local disc reads.
        event.respondWith((async () => {
            if (event.request.method !== 'GET') return new Response(null, { status: 405, headers: isolated });
            const cache = await caches.open('mkw-verified-runtime-v1');
            return await cache.match(event.request.url) ?? new Response('Runtime cache missing. Reload the launcher.', { status: 404, headers: isolated });
        })());
        return;
    }
    if (url.origin === scope.origin && url.pathname.startsWith('/__mkw/'))
        event.respondWith(serve(event, url.pathname).catch(error => new Response(error.message, { status: 503, headers: isolated })));
});
