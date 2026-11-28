// Requesting an adapter does not allocate a device or start the game. Check it
// before reading a multi-gigabyte disc or downloading the compiled runtime.
export async function checkGraphicsSupport(gpu, timeoutMilliseconds = 10000) {
    const unavailable = message => ({ supported: false, message });
    if (typeof gpu?.requestAdapter !== 'function')
        return unavailable('Use an up-to-date Chrome or Edge browser with hardware acceleration.');
    let timer;
    const expired = Symbol('graphics check timed out');
    try {
        const adapter = await Promise.race([
            Promise.resolve().then(() => gpu.requestAdapter({ forceFallbackAdapter: false })),
            new Promise(resolve => { timer = setTimeout(() => resolve(expired), timeoutMilliseconds); }),
        ]);
        if (adapter === expired)
            return unavailable('The graphics check timed out. Reload this page or relaunch your browser.');
        if (!adapter)
            return unavailable('No WebGPU graphics adapter is available. Enable hardware acceleration and relaunch your browser.');
        // The current API exposes this on GPUAdapterInfo. Keep the older
        // GPUAdapter property for browsers that still implement that layout.
        if ((adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter) === true)
            return unavailable('The browser is using software graphics. Enable hardware acceleration and relaunch your browser.');
        return { supported: true, message: 'Ready for your disc image.' };
    } catch {
        return unavailable('The graphics check failed. Relaunch your browser and check that hardware acceleration is enabled.');
    } finally { clearTimeout(timer); }
}
