import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import test from 'node:test';
import { decryptRawCbc, openDiscImage } from './product/disc-image.mjs';

const CLUSTER = 0x8000, PAYLOAD = 0x7c00, CLUSTERS = 4;
const COMMON_KEY = Buffer.from('ebe42a225e8593e448d9c5457381aaf7', 'hex');
const TITLE_KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const TITLE_ID = Buffer.from('00010000524d4350', 'hex');
const PARTITION = 0x50000, DATA_OFFSET = 0x20000;
const DOL = 0x3000, FST = 0x4000, MODULE = 0x7b00, MODULE_SIZE = 0x300, EXTRA = 0x9000;

const be32 = (bytes, offset, value) => new DataView(bytes.buffer, bytes.byteOffset).setUint32(offset, value, false);
const aes = (key, iv, data) => {
    const cipher = createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
    return Buffer.concat([cipher.update(data), cipher.final()]);
};
const pattern = (size, seed) => Uint8Array.from({ length: size }, (_, index) => (index * 31 + seed) & 0xff);

function filesystem({ fileName = 'extra.bin' } = {}) {
    const names = ['rel', 'StaticR.rel', fileName];
    const strings = [], nameOffsets = [];
    for (const name of names) { nameOffsets.push(strings.length); strings.push(...Buffer.from(name), 0); }
    const entries = 4, fst = new Uint8Array(entries * 12 + strings.length);
    fst[0] = 1; be32(fst, 8, entries);
    be32(fst, 12,(1 << 24) | nameOffsets[0]); be32(fst, 16, 0); be32(fst, 20, 3);
    be32(fst, 24, nameOffsets[1]); be32(fst, 28, MODULE / 4); be32(fst, 32, MODULE_SIZE);
    be32(fst, 36, nameOffsets[2]); be32(fst, 40, EXTRA / 4); be32(fst, 44, 0x10);
    fst.set(strings, entries * 12);
    return fst;
}

// Partition plaintext: boot.bin, apploader, a one-section DOL, the FST and two files.
// StaticR.rel straddles the first payload boundary to exercise multi-block reads.
function partitionData(options) {
    const data = new Uint8Array(CLUSTERS * PAYLOAD), fst = filesystem(options);
    data.set(Buffer.from(options.gameId ?? 'RMCP01'));
    be32(data, 0x18, 0x5d1c9ea3);
    be32(data, 0x420, DOL / 4); be32(data, 0x424, FST / 4); be32(data, 0x428, Math.ceil(fst.length / 4));
    be32(data, 0x2440 + 0x14, 0x40); be32(data, 0x2440 + 0x18, 0x20);
    be32(data, DOL, 0x100); be32(data, DOL + 0x90, 0x80);
    data.set(fst, FST);
    data.set(pattern(MODULE_SIZE, 7), MODULE);
    data.set(pattern(0x10, 99), EXTRA);
    return data;
}

function discImage({ encrypted = true, revision = 0, ...options } = {}) {
    const plain = partitionData(options);
    const physical = encrypted ? CLUSTERS * CLUSTER : plain.length;
    const image = new Uint8Array(PARTITION + DATA_OFFSET + physical);
    image.set(Buffer.from('RMCP01')); image[7] = revision;
    be32(image, 0x18, 0x5d1c9ea3);
    image[0x60] = encrypted ? 0 : 1; image[0x61] = encrypted ? 0 : 1;
    be32(image, 0x40000, 1); be32(image, 0x40004, 0x40020 / 4);
    be32(image, 0x40020, PARTITION / 4); be32(image, 0x40024, 0);
    const iv = Buffer.alloc(16); TITLE_ID.copy(iv);
    image.set(aes(COMMON_KEY, iv, TITLE_KEY), PARTITION + 0x1bf);
    image.set(TITLE_ID, PARTITION + 0x1dc);
    be32(image, PARTITION + 0x2b8, DATA_OFFSET / 4); be32(image, PARTITION + 0x2bc, physical / 4);
    const dataStart = PARTITION + DATA_OFFSET;
    if (!encrypted) { image.set(plain, dataStart); return image; }
    for (let cluster = 0; cluster < CLUSTERS; cluster++) {
        const base = dataStart + cluster * CLUSTER, blockIv = pattern(16, cluster);
        image.set(pattern(0x400, cluster + 50), base);
        image.set(blockIv, base + 0x3d0);
        image.set(aes(TITLE_KEY, blockIv, plain.subarray(cluster * PAYLOAD, (cluster + 1) * PAYLOAD)), base + 0x400);
    }
    return image;
}

const file = (disc, path) => disc.files.find(entry => entry.path === `/wiicompiled/disc/${path}`);

test('raw CBC decryption keeps plaintext that resembles PKCS#7 padding', async () => {
    const key = Buffer.alloc(16, 3), iv = Buffer.alloc(16, 9), plain = Buffer.alloc(32, 0x10);
    const imported = await crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['encrypt', 'decrypt']);
    assert.deepEqual(Buffer.from(await decryptRawCbc(imported, iv, aes(key, iv, plain))), plain);
    await assert.rejects(decryptRawCbc(imported, iv, new Uint8Array(15)), /Invalid encrypted disc block/);
});

for (const encrypted of [true, false]) {
    test(`an ${encrypted ? 'encrypted, hashed' : 'unencrypted'} image lists its filesystem and reads across blocks`, async () => {
        const messages = [];
        const disc = await openDiscImage(new Blob([discImage({ encrypted })]), { verify: false, progress: message => messages.push(message) });
        assert.equal(disc.gameId, 'RMCP01');
        assert.deepEqual(disc.files.map(entry => entry.path).sort(), [
            'files/extra.bin', 'files/rel/StaticR.rel', 'sys/apploader.img', 'sys/bi2.bin', 'sys/boot.bin', 'sys/fst.bin', 'sys/main.dol',
        ].map(path => `/wiicompiled/disc/${path}`));
        assert.equal(file(disc, 'sys/main.dol').size, 0x180);
        assert.equal(file(disc, 'sys/apploader.img').size, 0x80);
        assert.equal(file(disc, 'files/rel/StaticR.rel').url, '/__mkw/disc/files/rel/StaticR.rel');
        const module = file(disc, 'files/rel/StaticR.rel');
        assert.deepEqual(await disc.read(module, 0, module.size), pattern(MODULE_SIZE, 7));
        assert.deepEqual(await disc.read(module, 0x2f0, 0x100), pattern(MODULE_SIZE, 7).subarray(0x2f0));
        assert.equal((await disc.read(module, MODULE_SIZE, 4)).length, 0);
        assert.deepEqual(await disc.read(file(disc, 'files/extra.bin'), 0, 0x10), pattern(0x10, 99));
        assert.ok(messages.at(-1).startsWith('Disc verified'));
        if (encrypted) assert.ok(disc.stats.cacheHits > 0 && disc.stats.decryptedBlocks >= 2);
    });
}

test('verification rejects a disc whose executable does not match the supported build', async () => {
    await assert.rejects(openDiscImage(new Blob([discImage()])), /clean PAL revision 0 disc/);
});

test('the parser rejects unsupported, truncated and unsafe images with clear messages', async () => {
    const reject = (bytes, pattern, options = {}) => assert.rejects(openDiscImage(new Blob([bytes]), { verify: false, ...options }), pattern);
    await reject(new Uint8Array(0x1000), /complete Wii ISO/);
    const rvz = new Uint8Array(0x50000); rvz.set(Buffer.from('RVZ\x01'));
    await reject(rvz, /RVZ image/);
    await reject(new Uint8Array(0x50000), /not a Wii ISO/);
    const otherRegion = discImage(); otherRegion.set(Buffer.from('RMCE01'));
    await reject(otherRegion, /RMCP01, revision 0/);
    await reject(discImage({ revision: 1 }), /RMCP01, revision 0/);
    await reject(discImage().subarray(0, PARTITION + DATA_OFFSET + CLUSTER), /partition is incomplete/);
    await reject(discImage({ gameId: 'RMCE01' }), /could not be decrypted/);
    await reject(discImage({ fileName: '..' }), /Unsafe disc filename/);
    await reject(discImage(), /Invalid disc cache limit/, { cacheBlocks: 0 });
});

test('reads beyond the partition or with invalid positions are refused', async () => {
    const disc = await openDiscImage(new Blob([discImage()]), { verify: false });
    const outside = { ...file(disc, 'files/extra.bin'), discOffset: CLUSTERS * PAYLOAD };
    await assert.rejects(disc.read(outside, 0, 1), /Invalid file range/);
    await assert.rejects(disc.read(file(disc, 'files/extra.bin'), -1, 1), /Invalid disc read/);
});
