import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGraphicsSupport } from './product/graphics-check.mjs';

test('graphics preflight requires an available adapter, not only the WebGPU namespace', async () => {
    assert.equal((await checkGraphicsSupport(undefined)).supported, false);
    const result = await checkGraphicsSupport({ requestAdapter: async () => null });
    assert.equal(result.supported, false);
    assert.match(result.message, /No WebGPU graphics adapter/);
});

test('graphics preflight rejects current and legacy software fallback adapters', async () => {
    for (const adapter of [{ info: { isFallbackAdapter: true } }, { isFallbackAdapter: true }]) {
        const result = await checkGraphicsSupport({ requestAdapter: async () => adapter });
        assert.equal(result.supported, false);
        assert.match(result.message, /software graphics/);
    }
});

test('graphics preflight handles rejection and a stalled adapter request', async () => {
    const rejected = await checkGraphicsSupport({ requestAdapter: () => Promise.reject(new Error('driver unavailable')) });
    assert.equal(rejected.supported, false);
    assert.match(rejected.message, /graphics check failed/);
    let rejectLate;
    const delayed = await checkGraphicsSupport({ requestAdapter: () => new Promise((_, reject) => { rejectLate = reject; }) }, 5);
    assert.equal(delayed.supported, false);
    assert.match(delayed.message, /timed out/);
    rejectLate(new Error('late driver rejection must remain handled'));
    await new Promise(resolve => setImmediate(resolve));
});

test('graphics preflight accepts an adapter without allocating a device', async () => {
    let calls = 0;
    const result = await checkGraphicsSupport({ requestAdapter: async options => {
        calls++;
        assert.equal(options.forceFallbackAdapter, false);
        return { info: { isFallbackAdapter: false }, requestDevice() { throw new Error('Do not allocate a device during preflight'); } };
    } });
    assert.equal(result.supported, true);
    assert.equal(calls, 1);
    // Some older browsers expose no fallback flag. Availability is still checked;
    // the runtime performs its own device and feature validation afterward.
    assert.equal((await checkGraphicsSupport({ requestAdapter: async () => ({}) })).supported, true);
});
