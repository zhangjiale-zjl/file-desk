import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { ZipReader, Uint8ArrayReader, Uint8ArrayWriter } from '@zip.js/zip.js/lib/zip-core-external.js';
import { downloadArchive, archiveNames } from '../src/download/batch-download.mjs';
import { DOWNLOAD_BLOCK_BYTES as BLOCK } from '../src/download/parallel-download.mjs';

const record = (id, name, bytes) => ({ id, name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
function source(files, contents, onRequest = () => {}) {
  return async (path, options) => {
    const id = path.split('/')[3], file = files.find(file => file.id === id), data = contents.get(id);
    onRequest(id);
    const match = options.headers?.Range?.match(/^bytes=(\d+)-(\d+)$/), start = match ? Number(match[1]) : 0, end = match ? Number(match[2]) : file.size - 1;
    return new Response(data.subarray(start, end + 1), { status: match ? 206 : 200, headers: { 'x-file-sha256': file.sha256, etag: `"${file.sha256}"`, ...(match ? { 'content-range': `bytes ${start}-${end}/${file.size}` } : {}) } });
  };
}

test('batch ZIP preserves large logs, archives, empty files, and duplicate names byte for byte', async () => {
  const contents = new Map([['log', randomBytes(2 * BLOCK + 17)], ['zip', Buffer.from([0x50, 0x4b, 3, 4, 0, 255])], ['same', Buffer.from('重复名称\n')], ['empty', Buffer.alloc(0)]]);
  const files = [...contents].map(([id, bytes]) => record(id, id === 'zip' ? '../压缩包.zip' : id === 'empty' ? '空文件.txt' : '日志.log', bytes));
  const parts = [], progress = [], requests = [];
  const result = await downloadArchive([...files, files[0]], { write: async bytes => { parts.push(bytes); }, fetcher: source(files, contents, id => requests.push(id)), onProgress: value => progress.push(value) });
  assert.deepEqual(result, { count: 4, bytes: [...contents.values()].reduce((sum, bytes) => sum + bytes.length, 0) });
  const reader = new ZipReader(new Uint8ArrayReader(Buffer.concat(parts)), { useWebWorkers: false });
  try {
    const entries = await reader.getEntries();
    assert.deepEqual(entries.map(entry => entry.filename), ['日志.log', '压缩包.zip', '日志 (2).log', '空文件.txt']);
    for (const [index, entry] of entries.entries()) assert.deepEqual(Buffer.from(await entry.getData(new Uint8ArrayWriter())), contents.get(files[index].id));
    assert.equal(requests.filter(id => id === 'log').length, 3, 'large file keeps parallel range downloads');
    assert.equal(progress.at(-1).completed, 4); assert.equal(progress.at(-1).received, result.bytes);
  } finally { await reader.close(); }
});

test('archive names are safe to extract on Windows and never collide', () => {
  const names = archiveNames(['../../a.log', 'A.log', 'a (2).log', 'a.log', '..\\CON.txt', '../', 'name?.txt'].map(name => ({ name })));
  assert.deepEqual(names, ['a.log', 'A (2).log', 'a (2) (2).log', 'a (3).log', '_CON.txt', '文件', 'name_.txt']);
  assert.ok(names.every(name => !/[\\/]/.test(name)));
});

test('a corrupt file stops the ZIP before later files are requested', async () => {
  const bytes = Buffer.from('original'), files = [record('bad', '损坏.log', bytes), record('next', '后续.log', bytes)], calls = [], parts = [];
  const contents = new Map([['bad', Buffer.from('damaged!')], ['next', bytes]]);
  await assert.rejects(downloadArchive(files, { write: async bytes => { parts.push(bytes); }, fetcher: source(files, contents, id => calls.push(id)) }), /损坏.log.*完整性校验失败/);
  assert.deepEqual(calls, ['bad']);
  assert.equal(Buffer.concat(parts).includes(Buffer.from([0x50, 0x4b, 5, 6])), false, 'an invalid archive is never finalized');
});

test('cancel aborts stalled reads promptly and permits a fresh batch', { timeout: 3000 }, async () => {
  const controller = new AbortController(), bytes = Buffer.from('retry'), file = record('test', '日志.log', bytes);
  let started; const ready = new Promise(resolve => { started = resolve; }); let aborted = false;
  const operation = downloadArchive([file], { signal: controller.signal, write: async () => {}, fetcher: async (_, options) => { options.signal.addEventListener('abort', () => { aborted = true; }, { once: true }); started(); return new Promise(() => {}); } });
  const rejected = assert.rejects(operation, error => error.name === 'AbortError');
  await ready; controller.abort(); await rejected; assert.equal(aborted, true);
  const parts = [];
  assert.equal((await downloadArchive([file], { write: async bytes => { parts.push(bytes); }, fetcher: source([file], new Map([[file.id, bytes]])) })).count, 1);
  assert.ok(parts.length > 0);
});

test('disk failure cancels work and prevents saving a partial batch', { timeout: 3000 }, async () => {
  const file = record('disk', '日志.log', Buffer.from('test'));
  await assert.rejects(downloadArchive([file], { write: async () => { throw Error('磁盘已满'); }, fetcher: source([file], new Map([[file.id, Buffer.from('test')]])) }), /日志.log.*磁盘已满/);
});

test('a slow disk applies backpressure before the next file starts', async () => {
  const bytes = randomBytes(8 * BLOCK), files = [record('first', '大日志.log', bytes), record('next', '后续.log', Buffer.from('next'))], calls = [];
  let entered, release; const ready = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; }); let paused = false;
  const operation = downloadArchive(files, { fetcher: source(files, new Map([['first', bytes], ['next', Buffer.from('next')]]), id => calls.push(id)), write: async bytes => { if (!paused && bytes.length > 1024) { paused = true; entered(); await gate; } } });
  await ready;
  assert.ok(!calls.includes('next')); assert.ok(calls.length <= 6, 'range buffers and stream backpressure bound prefetching');
  release(); await operation; assert.ok(calls.includes('next'));
});
