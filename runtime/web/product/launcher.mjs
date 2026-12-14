import { checkGraphicsSupport } from './graphics-check.mjs';

const $ = id => document.getElementById(id);
const discInput = $('disc-file');
const discDrop = $('disc-drop');
const runtimeHost = $('runtime-host');
const playButton = $('play-game');
let selectedFile, token, gameFrame, statusTimer, saveInFlight;
let verifyingDisc = false, runtimeReady = false;
const launcherTitle = document.title, playingTitle = 'MKWiii · Playing';
const workerUrl = new URL('disc-worker.mjs', location.href);
const isolationRequested = new URL(location.href).searchParams.get('mkw-isolate') === '1';
function status(message, state = '') { $('launch-status').textContent = message; $('state-dot').className = `state-dot ${state}`; }
function discardRuntime() {
    clearInterval(statusTimer); gameFrame?.remove(); gameFrame = null;
    runtimeReady = false;
    playButton.disabled = true; $('play-label').textContent = 'Start game';
    runtimeHost.classList.remove('playing');
    runtimeHost.setAttribute('aria-hidden', 'true');
    runtimeHost.inert = true;
}
function runtimeLoadFailed(message) {
    discardRuntime();
    if (verifyingDisc) return;
    if (selectedFile && token) {
        status(`${message} Retry using your selected ISO.`, 'error');
        $('play-label').textContent = 'Retry game';
        $('play-game').disabled = false;
    } else {
        status(message, 'error');
    }
}
const wasm = globalThis.WebAssembly;
const hasWasmSuspension = typeof wasm?.Suspending === 'function' && typeof wasm?.promising === 'function';
const hasLocalDiscServices = Boolean(navigator.serviceWorker && navigator.locks && globalThis.crypto?.subtle);
const requiresGrowableMemory = document.documentElement.dataset.requiresGrowableMemory === 'true';
const hasGrowableMemory = typeof wasm?.Memory?.prototype.toResizableBuffer === 'function';
const requirements = [
    ['Secure connection', globalThis.isSecureContext],
    ['Cross-origin isolation', globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined'],
    ['WebGPU graphics adapter', navigator.gpu ? null : false],
    ['WebAssembly JSPI', hasWasmSuspension],
    ['Local disc and browser storage', hasLocalDiscServices],
];
if (requiresGrowableMemory) requirements.push(['Growable WebAssembly memory', hasGrowableMemory]);
function showRequirements() {
    $('requirements').replaceChildren(...requirements.map(([text, passed]) => {
        const li = document.createElement('li'); li.textContent = passed === null
            ? requirements.some(([, value]) => value === false) ? 'WebGPU graphics adapter (not checked)' : 'Checking graphics adapter…'
            : `${text} (${passed ? 'available' : 'unavailable'})`;
        li.className = passed === null ? '' : passed ? 'passed' : 'failed'; return li;
    }));
}
showRequirements();
if (requirements.some(([, passed]) => passed === false)) {
    if (!globalThis.isSecureContext) {
        status('Open the launcher over HTTPS or on localhost.', 'error');
    } else if (!globalThis.crossOriginIsolated) {
        if (window.top === window) {
            // After a hard reload the worker could not add the isolation headers, so offer it again.
            if (hasLocalDiscServices && (!isolationRequested || !navigator.serviceWorker.controller)) {
                $('enable-isolation').hidden = false;
                status('Enable browser isolation to reload this launcher and select your ISO.');
            } else {
                status('This site needs cross-origin isolation to run the game. Ask the site owner to check the hosting headers.', 'error');
            }
            $('hosting-help').hidden = false;
        } else {
            status('Open the launcher in its own tab to check whether the game can run.', 'error');
            $('open-launcher').href = location.href;
            $('embedded-help').hidden = false;
        }
    } else if (typeof SharedArrayBuffer === 'undefined') {
        status('This browser has disabled shared memory. Open the launcher in an up-to-date Chrome or Edge browser.', 'error');
    } else if (!wasm) {
        status('WebAssembly is unavailable. Enable it in your browser or open the launcher in Chrome or Edge.', 'error');
    } else if (!hasWasmSuspension) {
        status('This browser is missing WebAssembly JSPI. Update Chrome or Edge and reload the launcher.', 'error');
    } else if (requiresGrowableMemory && !hasGrowableMemory) {
        status('This build needs growable WebAssembly memory. Update Chrome or Edge and reload the launcher.', 'error');
    } else if (!hasLocalDiscServices) {
        status('This browser has blocked services for local disc access and saves. Check site settings or try a regular Chrome or Edge window.', 'error');
    } else {
        status('WebGPU is unavailable. Enable hardware acceleration in Chrome or Edge and relaunch the browser.', 'error');
    }
} else {
    status('Checking graphics adapter…');
    checkGraphicsSupport(navigator.gpu).then(result => {
        requirements[2][1] = result.supported;
        discInput.disabled = !result.supported;
        showRequirements(); status(result.message, result.supported ? '' : 'error');
    });
}
let gamepadAccessBlocked = false;
$('enable-isolation').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    status('Preparing the isolated launcher…');
    try {
        await worker();
        const url = new URL(location.href);
        url.searchParams.set('mkw-isolate', '1');
        location.replace(url);
    } catch (error) {
        button.disabled = false;
        status(`Browser isolation could not start. ${error.message}`, 'error');
    }
});
function controllers() {
    if (gamepadAccessBlocked) return;
    let pads;
    try {
        pads = Array.from(navigator.getGamepads?.() ?? []).filter(pad => pad?.connected).slice(0, 4);
    } catch (error) {
        if (error?.name !== 'SecurityError') throw error;
        gamepadAccessBlocked = true;
        pads = [];
    }
    [...$('controllers').children].forEach((item, index) => item.classList.toggle('connected', index < pads.length));
    const controllerStatus = $('controller-status');
    const message = gamepadAccessBlocked ? 'This page blocks controller access. You can use keyboard and mouse.'
        : pads.length ? `${pads.length} controller${pads.length === 1 ? '' : 's'} detected. Assign players with F10 in the game.`
            : 'Connect a controller and press a button to detect it.';
    if (controllerStatus.textContent !== message) controllerStatus.textContent = message;
}
window.addEventListener('gamepadconnected', controllers); window.addEventListener('gamepaddisconnected', controllers);
setInterval(() => { if (!document.hidden && !$('launcher').hidden) controllers(); }, 1000);
navigator.serviceWorker?.addEventListener('message', event => {
    if (selectedFile && event.data?.type === 'mkw-request-disc' && event.data.token === token && event.ports[0] &&
        event.source?.scriptURL === workerUrl.href)
        event.ports[0].postMessage({ file: selectedFile });
});
function worker() {
    const serviceWorker = navigator.serviceWorker;
    return new Promise((resolve, reject) => {
        let registered = false, settled = false;
        const cleanup = () => {
            settled = true; clearTimeout(timer); serviceWorker.removeEventListener('controllerchange', check);
        };
        const check = () => {
            const controller = serviceWorker.controller;
            if (registered && controller?.scriptURL === workerUrl.href) { cleanup(); resolve(controller); }
        };
        const timer = setTimeout(() => {
            cleanup(); reject(new Error('The disc reader did not activate. Reload this page and retry.'));
        }, 15000);
        serviceWorker.addEventListener('controllerchange', check);
        Promise.resolve().then(() => serviceWorker.register(workerUrl, { type: 'module', scope: './' })).then(registration => {
            if (settled) return;
            registered = true; check();
            // A hard reload bypasses the worker, and an already-active worker never claims
            // the page again. It still serves this page's messages and later navigations.
            const active = registration.active;
            if (!settled && !serviceWorker.controller && active?.scriptURL === workerUrl.href &&
                !registration.installing && !registration.waiting) { cleanup(); resolve(active); }
        }, error => { if (!settled) { cleanup(); reject(error); } });
    });
}

function showDisc(file) {
    $('disc-label').textContent = file?.name ?? 'Choose your ISO';
    $('disc-detail').textContent = file ? `${(file.size / 1024 ** 3).toFixed(2)} GB · kept on this device`
        : 'or drop it anywhere on this page';
}
async function choose(file) {
    if (discInput.disabled || !file) return;
    discDrop.classList.remove('dragging');
    if (!file.name.toLowerCase().endsWith('.iso')) {
        status('Choose an ISO image. Convert RVZ, WBFS or compressed images to ISO first.', 'error');
        return;
    }
    discInput.disabled = true;
    playButton.disabled = true;
    verifyingDisc = true;
    discDrop.setAttribute('aria-busy', 'true');
    showDisc(file);
    try {
        status('Opening local disc reader…');
        const candidateToken = crypto.randomUUID();
        const active = await worker();
        await new Promise((resolve, reject) => {
            const channel = new MessageChannel();
            const finish = error => {
                clearTimeout(timer);
                channel.port1.onmessage = channel.port1.onmessageerror = null;
                channel.port1.close();
                if (error) reject(error);
                else resolve();
            };
            const timer = setTimeout(() => finish(new Error('Disc verification took too long. Please retry.')), 120000);
            channel.port1.onmessage = event => {
                if (event.data?.type === 'progress') status(event.data.message);
                else if (event.data?.type === 'ready') finish();
                else finish(new Error(event.data?.message ?? 'The disc reader did not send a valid response. Please retry.'));
            };
            channel.port1.onmessageerror = () => finish(new Error('The disc reader could not send its response. Please retry.'));
            try {
                active.postMessage({ type: 'mkw-mount-disc', token: candidateToken, file }, [channel.port2]);
            } catch (error) {
                channel.port2.close();
                finish(error);
            }
        });
        selectedFile = file;
        token = candidateToken;
        discardRuntime();
        prepareGame();
    } catch (error) {
        showDisc(selectedFile);
        if (runtimeReady) {
            status(`${error.message} Start game to use your previous ISO.`, 'error');
            playButton.disabled = false;
        } else if (gameFrame) {
            status(`${error.message} Your previous ISO is still loading.`, 'error');
        } else if (selectedFile) {
            $('play-label').textContent = 'Load game';
            playButton.disabled = false;
            status(`${error.message} Choose Load game to use your verified ISO.`, 'error');
        } else {
            status(error.message, 'error');
        }
    }
    finally {
        verifyingDisc = false;
        discInput.disabled = false;
        discDrop.removeAttribute('aria-busy');
    }
}
function prepareGame() {
    $('play-game').disabled = true;
    $('play-label').textContent = 'Start game';
    status('Disc verified. Loading the game runtime…');
    gameFrame = document.createElement('iframe'); gameFrame.title = 'MKWiii game'; gameFrame.allow = 'autoplay; fullscreen';
    const gameUrl = new URL('WiiCompiled.html', location.href); gameUrl.searchParams.set('play', '1'); gameUrl.searchParams.set('localDisc', token);
    if (isolationRequested) gameUrl.searchParams.set('mkw-isolate', '1');
    for (const arg of new URLSearchParams(location.search).getAll('arg')) gameUrl.searchParams.append('arg', arg);
    gameFrame.src = gameUrl; runtimeHost.append(gameFrame);
    let lastProgress = performance.now(), lastStatus;
    statusTimer = setInterval(() => {
        try {
            const probe = gameFrame?.contentWindow?.mkwProbe?.();
            if (probe?.aborted) { runtimeLoadFailed(probe.aborted); return; }
            const text = gameFrame?.contentDocument?.getElementById('status')?.textContent;
            if (text && text !== lastStatus && !text.startsWith('Ready.')) {
                lastStatus = text; lastProgress = performance.now();
                if (!verifyingDisc) status(text);
            }
        } catch { /* Wait for the same-origin game document to load. */ }
        if (performance.now() - lastProgress >= 180000) {
            runtimeLoadFailed('The game took too long to load.');
        }
    }, 300);
}
discInput.addEventListener('change', event => {
    const file = event.target.files[0]; event.target.value = ''; choose(file);
});
function isFileDrag(event) {
    return event.dataTransfer?.types.includes('Files');
}
function canChooseDisc() { return !$('launcher').hidden && !discInput.disabled; }
for (const type of ['dragenter', 'dragover']) discDrop.addEventListener(type, event => {
    if (isFileDrag(event) && canChooseDisc()) discDrop.classList.add('dragging');
});
discDrop.addEventListener('dragleave', () => discDrop.classList.remove('dragging'));
window.addEventListener('dragover', event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canChooseDisc() ? 'copy' : 'none';
});
window.addEventListener('drop', event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    discDrop.classList.remove('dragging');
    if (!canChooseDisc()) return;
    const { files } = event.dataTransfer;
    if (files.length === 1) choose(files[0]);
    else if (files.length > 1) status('Choose one ISO at a time.', 'error');
});
window.addEventListener('message', event => {
    if (event.origin !== location.origin || event.source !== gameFrame?.contentWindow) return;
    if (event.data?.type === 'mkw-runtime-ready') {
        clearInterval(statusTimer);
        runtimeReady = true;
        if (!verifyingDisc) {
            status('Ready to race. Your progress saves in this browser.', 'ready');
            playButton.disabled = false;
        }
    } else if (['mkw-runtime-failed', 'mkw-runtime-stopped'].includes(event.data?.type)) {
        clearInterval(statusTimer);
        if ($('game-stage').hidden) runtimeLoadFailed(event.data.message);
        else {
            $('game-state').textContent = 'Game stopped. Open Browser controls for details.';
            exitWithoutSaving.hidden = false;
        }
    }
});
$('play-game').addEventListener('click', () => {
    if ($('play-game').disabled) return;
    if (!gameFrame) { if (selectedFile && token) prepareGame(); return; }
    const start = gameFrame.contentDocument?.getElementById('start-game');
    const canvas = gameFrame.contentDocument?.getElementById('canvas');
    if (!start || !canvas) {
        runtimeLoadFailed('The prepared game closed.'); return;
    }
    $('launcher').hidden = true; $('game-stage').hidden = false;
    document.title = playingTitle;
    // Moving a live iframe between DOM parents reloads its browsing context.
    // Reveal the existing host so the prepared Wasm instance is preserved.
    runtimeHost.classList.add('playing');
    runtimeHost.setAttribute('aria-hidden', 'false');
    runtimeHost.inert = false;
    // Keep the user's gesture in the same-origin frame for audio activation.
    start.click(); canvas.focus();
});
const fullscreenButton = $('game-fullscreen');
fullscreenButton.hidden = !document.fullscreenEnabled;
document.addEventListener('fullscreenchange', () => {
    fullscreenButton.textContent = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
    gameFrame?.contentDocument?.getElementById('canvas')?.focus();
});
fullscreenButton.addEventListener('click', async () => {
    try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
    } catch (error) {
        $('game-state').textContent = error.message;
    }
});
// Closing or reloading the tab mid-game skips Save & exit, so ask first.
window.addEventListener('beforeunload', event => {
    if (!$('game-stage').hidden) event.preventDefault();
});
const backButton = $('back-launcher');
const exitWithoutSaving = $('exit-without-saving');
const backupHint = 'Download a save backup from Browser controls.';
function returnToLauncher(saved) {
    discardRuntime();
    $('game-stage').hidden = true;
    $('launcher').hidden = false;
    document.title = launcherTitle;
    $('game-state').textContent = 'Playing locally';
    exitWithoutSaving.hidden = true;
    status(saved ? 'Progress saved. Your selected ISO is ready to use again.'
        : 'Game closed. You can reload your selected ISO and resume from the last saved progress.', saved ? 'ready' : '');
    $('play-label').textContent = 'Load game';
    $('play-game').disabled = false;
    $('play-game').focus();
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
}
exitWithoutSaving.addEventListener('click', () => {
    if (window.confirm('Return to the launcher? Progress that has not been saved may be lost.')) {
        saveInFlight = null;
        returnToLauncher(false);
    }
});
backButton.addEventListener('click', async () => {
    const gameState = $('game-state');
    if (saveInFlight) {
        gameState.textContent = `The previous save is still pending. ${backupHint}`;
        return;
    }
    backButton.disabled = true;
    exitWithoutSaving.hidden = true;
    gameState.textContent = 'Saving…';
    const frame = gameFrame;
    const save = Promise.resolve().then(() => frame.contentWindow.Module.mkwSyncSaves());
    saveInFlight = save;
    const release = () => { if (saveInFlight === save) saveInFlight = null; };
    save.then(release, release);
    let timer;
    try {
        await Promise.race([save, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Browser storage took too long')), 20000);
        })]);
    } catch (error) {
        gameState.textContent = `Could not finish saving. ${error.message}. ${backupHint}`;
        exitWithoutSaving.hidden = false;
        return;
    } finally {
        clearTimeout(timer);
        backButton.disabled = false;
    }
    returnToLauncher(true);
});
const cleanUrl = new URL(location.href); cleanUrl.searchParams.delete('discSession'); history.replaceState(null, '', cleanUrl);
