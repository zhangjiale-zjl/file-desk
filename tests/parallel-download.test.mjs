import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { downloadVerified, DOWNLOAD_BLOCK_BYTES as BLOCK } from '../src/download/parallel-download.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const record = bytes => ({ id: 'test-download', size: bytes.length, sha256: sha(bytes) });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function response(file, bytes, options, changes = {}) {
  const range = options.headers?.Range;
  const match = range && /^bytes=(\d+)-(\d+)$/.exec(range);
  const start = match ? Number(match[1]) : 0, end = match ? Number(match[2]) : file.size - 1;
  const headers = { 'x-file-sha256': file.sha256, etag: `"${file.sha256}"`, ...(match ? { 'content-range': `bytes ${start}-${end}/${file.size}` } : {}) };
  return new Response(bytes, { status: match ? 206 : 200, headers: { ...headers, ...changes } });
}

test('parallel downloads reorder responses and bound prefetching while the destination is slow', async () => {
  const bytes = randomBytes(6 * BLOCK + 127), file = record(bytes), parts = [], calls = [], progress = [];
  const entered = deferred(), release = deferred(); let active = 0, peak = 0;
  const fetcher = async (path, options) => {
    assert.equal(options.headers['If-Range'], `"${file.sha256}"`);
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range), start = Number(a), end = Number(b);
    calls.push(start); active++; peak = Math.max(peak, active);
    const body = new ReadableStream({ start(controller) { setTimeout(() => { active--; controller.enqueue(bytes.subarray(start, end + 1)); controller.close(); }, start === 0 ? 30 : 5); } });
    return response(file, body, options);
  };
  const operation = downloadVerified(file, { fetcher, onProgress: value => progress.push(value), write: async part => {
    if (!parts.length) { entered.resolve(); await release.promise; }
    parts.push(part);
  } });
  await entered.promise;
  assert.equal(calls.length, 5, 'only four future ranges may be buffered while the first disk write waits');
  release.resolve(); await operation;
  assert.ok(peak > 1 && peak <= 4); assert.equal(calls.length, 7);
  assert.deepEqual(Buffer.concat(parts), bytes);
  assert.ok(parts.every(part => part.length <= BLOCK));
  assert.equal(progress.at(-1), bytes.length);
  assert.ok(progress.every((value, index) => value <= bytes.length && (!index || value >= progress[index - 1])));
});

test('a truncated range retries only that range without duplicating bytes or progress', async () => {
  const bytes = randomBytes(2 * BLOCK + 17), file = record(bytes), calls = new Map(), parts = [], progress = [];
  await downloadVerified(file, { onProgress: n => progress.push(n), write: async bytes => parts.push(bytes), fetcher: async (path, options) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range), start = Number(a), end = Number(b), count = (calls.get(start) ?? 0) + 1;
    calls.set(start, count);
    return response(file, bytes.subarray(start, end + 1 - (start === BLOCK && count === 1 ? 1 : 0)), options);
  } });
  assert.equal(calls.get(BLOCK), 2); assert.equal(calls.get(0), 1); assert.equal(calls.get(2 * BLOCK), 1);
  assert.deepEqual(Buffer.concat(parts), bytes); assert.ok(progress.every(n => n <= bytes.length));
});

test('servers ignoring Range fall back to one stream with batched writes', async () => {
  const bytes = randomBytes(BLOCK + 93), file = record(bytes), parts = []; let calls = 0, offset = 0;
  await downloadVerified(file, { write: async part => parts.push(part), fetcher: async () => {
    calls++;
    const body = new ReadableStream({ pull(controller) { if (offset === bytes.length) return controller.close(); const end = Math.min(bytes.length, offset + 32_768); controller.enqueue(bytes.subarray(offset, end)); offset = end; } });
    return response(file, body, { headers: {} });
  } });
  assert.equal(calls, 1); assert.equal(parts.length, 2); assert.deepEqual(Buffer.concat(parts), bytes);
});

test('wrong byte ranges or corrupted content fail integrity checks', async () => {
  const bytes = randomBytes(BLOCK + 93), file = record(bytes);
  await assert.rejects(downloadVerified(file, { write: async () => assert.fail('invalid ranges must not be written'), fetcher: async (path, options) => response(file, bytes.subarray(0, BLOCK), options, { 'content-range': `bytes 1-${BLOCK}/${file.size}` }) }), /区间响应不一致/);
  await assert.rejects(downloadVerified(file, { write: async () => {}, fetcher: async (path, options) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range), part = Buffer.from(bytes.subarray(Number(a), Number(b) + 1)); part[0] ^= 1;
    return response(file, part, options);
  } }), /完整性校验失败/);
});

test('cancelling stalled parallel reads promptly aborts every request', async () => {
  const bytes = Buffer.alloc(3 * BLOCK + 1), file = record(bytes), controller = new AbortController(), opened = deferred(), signals = [];
  const operation = downloadVerified(file, { signal: controller.signal, write: async () => assert.fail('stalled data must not be written'), fetcher: async (path, options) => {
    signals.push(options.signal); if (signals.length === 4) opened.resolve();
    return response(file, new ReadableStream(), options);
  } });
  await opened.promise; controller.abort();
  await assert.rejects(operation, error => error.name === 'AbortError');
  assert.equal(signals.length, 4); assert.ok(signals.every(signal => signal.aborted));
});

test('small and empty files use one request and preserve the full checksum', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from('小日志\r\n')]) {
    const file = record(bytes), parts = []; let calls = 0;
    await downloadVerified(file, { write: async part => parts.push(part), fetcher: async (path, options) => { calls++; assert.equal(options.headers.Range, undefined); return response(file, bytes, options); } });
    assert.equal(calls, 1); assert.deepEqual(Buffer.concat(parts), bytes);
  }
});
