// Wii disc format references: Dolphin DiscIO/VolumeWii and IOS/ES ticket layouts.
// Reads the selected Blob in bounded slices; no disc bytes are uploaded or persisted.
const CLUSTER = 0x8000, PAYLOAD = 0x7c00;
const BLOCKS_PER_BATCH = 8;
const COMMON_KEY = Uint8Array.from('ebe42a225e8593e448d9c5457381aaf7'.match(/../g), byte => parseInt(byte, 16));
const EXPECTED = {
    'sys/main.dol': '80d18895b39c63bd80f457398bfcbb91b7d16ac116a41a88967e954080155b05',
    'files/rel/StaticR.rel': '16d9d146112541fefea701ecb5bc1a496f9d50e4a752fbb5b6778e7c6399f67d',
};
const u32 = (bytes, offset) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, false);
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

// WebCrypto CBC always removes PKCS#7 padding. Append a valid encrypted padding
// block using the last ciphertext block as IV, so raw disc plaintext is retained.
export async function decryptRawCbc(key, iv, ciphertext) {
    if (!ciphertext.length || ciphertext.length % 16) throw new Error('Invalid encrypted disc block');
    const padding = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: ciphertext.slice(-16) }, key, new Uint8Array());
    const padded = new Uint8Array(ciphertext.length + 16);
    padded.set(ciphertext); padded.set(new Uint8Array(padding), ciphertext.length);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, padded));
}

export async function openDiscImage(blob, { verify = true, progress = () => {}, cacheBlocks = 2048 } = {}) {
    if (!blob || typeof blob.slice !== 'function' || !Number.isSafeInteger(blob.size) || blob.size < 0x50000)
        throw new Error('Choose a complete Wii ISO disc image.');
    if (!Number.isInteger(cacheBlocks) || cacheBlocks < 1 || cacheBlocks > 4096) throw new Error('Invalid disc cache limit');
    const stats = { bytesRead: 0, decryptedBlocks: 0, cacheHits: 0 };
    async function raw(offset, length) {
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > blob.size)
            throw new Error('The disc image is truncated or has invalid offsets.');
        const bytes = new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
        if (bytes.length !== length) throw new Error('The selected disc image could not be read.');
        stats.bytesRead += length;
        return bytes;
    }
    progress('Checking disc image…');
    const header = await raw(0, 0x100);
    if (new TextDecoder().decode(header.subarray(0, 4)) === 'RVZ\x01')
        throw new Error('This is an RVZ image. Convert it to ISO before selecting it here.');
    if (u32(header, 0x18) !== 0x5d1c9ea3) throw new Error('This is not a Wii ISO disc image.');
    if (new TextDecoder().decode(header.subarray(0, 6)) !== 'RMCP01' || header[7] !== 0)
        throw new Error('Choose the clean PAL Mario Kart Wii disc (RMCP01, revision 0).');
    const hashes = header[0x60] === 0, encrypted = header[0x61] === 0;
    if (encrypted && !hashes) throw new Error('This disc uses an unsupported partition layout.');
    const groups = await raw(0x40000, 32);
    let partition;
    for (let group = 0; group < 4 && partition === undefined; group++) {
        const count = u32(groups, group * 8), table = u32(groups, group * 8 + 4) * 4;
        if (count > 256) throw new Error('Invalid disc partition table.');
        if (!count) continue;
        const entries = await raw(table, count * 8);
        for (let index = 0; index < count; index++) {
            if (u32(entries, index * 8 + 4) === 0) { partition = u32(entries, index * 8) * 4; break; }
        }
    }
    if (partition === undefined) throw new Error('The ISO has no game partition.');
    const ticket = await raw(partition, 0x2c0);
    const dataStart = partition + u32(ticket, 0x2b8) * 4;
    const physicalSize = u32(ticket, 0x2bc) * 4;
    if (!physicalSize || dataStart + physicalSize > blob.size) throw new Error('The game partition is incomplete.');
    const logicalSize = hashes ? Math.floor(physicalSize / CLUSTER) * PAYLOAD : physicalSize;
    let key;
    if (encrypted) {
        if (ticket[0x1f1] !== 0) throw new Error('The disc uses an unsupported common key.');
        const common = await crypto.subtle.importKey('raw', COMMON_KEY, 'AES-CBC', false, ['encrypt', 'decrypt']);
        const iv = new Uint8Array(16); iv.set(ticket.subarray(0x1dc, 0x1e4));
        const title = await decryptRawCbc(common, iv, ticket.slice(0x1bf, 0x1cf));
        key = await crypto.subtle.importKey('raw', title, 'AES-CBC', false, ['encrypt', 'decrypt']);
    }
    const cache = new Map();
    async function block(index) {
        let pending = cache.get(index);
        if (pending) { stats.cacheHits++; cache.delete(index); }
        else pending = (async () => {
            const bytes = await raw(dataStart + index * CLUSTER, CLUSTER);
            if (!encrypted) return bytes.slice(0x400);
            const plain = await decryptRawCbc(key, bytes.subarray(0x3d0, 0x3e0), bytes.subarray(0x400));
            stats.decryptedBlocks++;
            return plain;
        })();
        cache.set(index, pending);
        while (cache.size > cacheBlocks) cache.delete(cache.keys().next().value);
        try { return await pending; }
        catch (error) {
            if (cache.get(index) === pending) cache.delete(index);
            throw error;
        }
    }
    async function readPartition(offset, length) {
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > logicalSize)
            throw new Error('Invalid file range in the game partition.');
        if (!hashes) return raw(dataStart + offset, length);
        if (length === 0) return new Uint8Array();
        const withinFirstBlock = offset % PAYLOAD;
        if (length <= PAYLOAD - withinFirstBlock) {
            const bytes = await block(Math.floor(offset / PAYLOAD));
            return bytes.slice(withinFirstBlock, withinFirstBlock + length);
        }
        const result = new Uint8Array(length);
        async function copyBlock(index, within, count, destination) {
            const bytes = await block(index);
            result.set(bytes.subarray(within, within + count), destination);
        }
        for (let copied = 0; copied < length;) {
            const pending = [];
            while (copied < length && pending.length < BLOCKS_PER_BATCH) {
                const position = offset + copied, within = position % PAYLOAD;
                const count = Math.min(length - copied, PAYLOAD - within);
                pending.push(copyBlock(Math.floor(position / PAYLOAD), within, count, copied));
                copied += count;
            }
            await Promise.all(pending);
        }
        return result;
    }
    progress('Reading the game filesystem…');
    const boot = await readPartition(0, 0x440);
    if (new TextDecoder().decode(boot.subarray(0, 6)) !== 'RMCP01' || u32(boot, 0x18) !== 0x5d1c9ea3)
        throw new Error('The game partition could not be decrypted.');
    const fstOffset = u32(boot, 0x424) * 4, fstSize = u32(boot, 0x428) * 4;
    if (fstSize < 12 || fstSize > 16 * 1024 * 1024) throw new Error('Invalid game filesystem size.');
    const fst = await readPartition(fstOffset, fstSize), entries = u32(fst, 8);
    if (!entries || entries > 200000 || entries * 12 > fst.length || fst[0] !== 1)
        throw new Error('Invalid game filesystem table.');
    const files = [], paths = new Set(), stack = [{ path: '', end: entries, index: 0 }];
    const add = (path, offset, size) => {
        if (paths.has(path) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || offset + size > logicalSize)
            throw new Error('Invalid or duplicate file in the disc image.');
        paths.add(path);
        files.push({ path: `/wiicompiled/disc/${path}`, size, discOffset: offset,
            url: `/__mkw/disc/${path.split('/').map(encodeURIComponent).join('/')}` });
    };
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (let index = 1; index < entries; index++) {
        while (index >= stack.at(-1).end) stack.pop();
        const word = u32(fst, index * 12), start = entries * 12 + (word & 0xffffff);
        let end = start;
        while (end < fst.length && fst[end]) end++;
        if (start >= fst.length || end === fst.length) throw new Error('Invalid disc filename.');
        const name = decoder.decode(fst.subarray(start, end));
        if (!name || name === '.' || name === '..' || /[\/\\\x00-\x1f]/.test(name)) throw new Error('Unsafe disc filename.');
        const path = stack.at(-1).path + name;
        if (word >>> 24 === 1) {
            const endIndex = u32(fst, index * 12 + 8);
            if (stack.length > 64 || u32(fst, index * 12 + 4) !== stack.at(-1).index || endIndex <= index || endIndex > stack.at(-1).end)
                throw new Error('Invalid disc directory.');
            stack.push({ path: `${path}/`, end: endIndex, index });
        } else if (word >>> 24 === 0) add(`files/${path}`, u32(fst, index * 12 + 4) * 4, u32(fst, index * 12 + 8));
        else throw new Error('Invalid disc filesystem entry.');
    }
    const dolOffset = u32(boot, 0x420) * 4, dol = await readPartition(dolOffset, 0x100);
    let dolSize = 0x100;
    for (let section = 0; section < 18; section++) {
        const offset = u32(dol, section * 4), size = u32(dol, 0x90 + section * 4);
        if (size && offset < 0x100) throw new Error('Invalid executable section.');
        if (size) dolSize = Math.max(dolSize, offset + size);
    }
    add('sys/boot.bin', 0, 0x440); add('sys/bi2.bin', 0x440, 0x2000);
    add('sys/main.dol', dolOffset, dolSize); add('sys/fst.bin', fstOffset, fstSize);
    const apploader = await readPartition(0x2440, 0x20);
    add('sys/apploader.img', 0x2440, 0x20 + u32(apploader, 0x14) + u32(apploader, 0x18));
    async function read(file, position, length) {
        if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0)
            throw new Error('Invalid disc read.');
        const size = Math.max(0, Math.min(length, file.size - position));
        return size ? readPartition(file.discOffset + position, size) : new Uint8Array();
    }
    if (verify) {
        const mismatch = 'This build needs the clean PAL revision 0 disc. The executable or game module does not match.';
        progress('Verifying game executable and module…');
        const targets = Object.entries(EXPECTED).map(([path, expected]) => {
            const file = files.find(file => file.path === `/wiicompiled/disc/${path}`);
            if (!file || file.size > 16 * 1024 * 1024) throw new Error(mismatch);
            return { file, expected };
        });
        const checked = await Promise.all(targets.map(async ({ file, expected }) => {
            const bytes = await read(file, 0, file.size);
            return hex(await crypto.subtle.digest('SHA-256', bytes)) === expected;
        }));
        if (!checked.every(Boolean)) throw new Error(mismatch);
    }
    progress('Disc verified. Preparing the browser runtime…');
    return { version: 1, files, read, stats, gameId: 'RMCP01', revision: 0 };
}
