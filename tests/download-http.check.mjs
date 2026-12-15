import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { downloadVerified, DOWNLOAD_BLOCK_BYTES } from '../src/download/parallel-download.mjs';

const base = process.argv.find(x => x.startsWith('--base='))?.slice(7) ?? 'http://127.0.0.1:5187';
let authentication = {};
if (process.argv.includes('--auth-stdin')) {
  console.log('Ready for private download test headers on stdin (input is hidden).');
  authentication = JSON.parse(await new Promise(resolve => {
    let value = ''; process.stdin.setEncoding('utf8'); if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on('data', function receive(chunk) { value += chunk; if (/[\r\n]/.test(value)) { process.stdin.off('data', receive); if (process.stdin.isTTY) process.stdin.setRawMode(false); process.stdin.pause(); resolve(value.trim()); } });
    process.stdin.resume();
  }));
}
const request = (path, options = {}) => fetch(base + path, { ...options, headers: { ...authentication, ...options.headers }, signal: options.signal ?? AbortSignal.timeout(90_000) });
const json = async (path, options) => { const response = await request(path, options), text = await response.text(); assert.ok(response.ok, `${path}: ${response.status} ${text.slice(0, 200)}`); return JSON.parse(text); };
const post = (path, data) => json(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const bytes = randomBytes(5 * 1024 ** 2 + 17), id = randomUUID(), sha256 = createHash('sha256').update(bytes).digest('hex');
const file = { id, name: `并行下载协议验证-${Date.now()}.bin`, size: bytes.length, sha256, direction: 'to-internal' };
try {
  await post('/api/transfers', file);
  await json(`/api/transfers/${id}/direct`, { method: 'PUT', body: bytes });
  await post(`/api/transfers/${id}/complete`, {});
  const path = `/api/files/${id}/download`, etag = `"${sha256}"`;
  const head = await request(path, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(head.headers.get('accept-ranges'), 'bytes'); assert.equal(head.headers.get('etag'), etag); assert.equal((await head.arrayBuffer()).byteLength, 0);
  for (const [range, first, last] of [['bytes=0-99', 0, 99], ['bytes=100-999', 100, 999], ['bytes=-31', bytes.length - 31, bytes.length - 1], [`bytes=${bytes.length - 23}-`, bytes.length - 23, bytes.length - 1], [`bytes=${bytes.length - 11}-${bytes.length + 100}`, bytes.length - 11, bytes.length - 1]]) {
    const response = await request(path, { headers: { Range: range, 'If-Range': etag } });
    assert.equal(response.status, 206); assert.equal(response.headers.get('content-range'), `bytes ${first}-${last}/${bytes.length}`);
    if (response.headers.has('content-length')) assert.equal(response.headers.get('content-length'), String(last - first + 1));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(first, last + 1));
  }
  for (const range of [`bytes=${bytes.length}-`, 'bytes=9-3', 'bytes=0-1,3-4', 'bytes=-0', 'garbage']) {
    const response = await request(path, { headers: { Range: range } }); assert.equal(response.status, 416); assert.equal(response.headers.get('content-range'), `bytes */${bytes.length}`); await response.arrayBuffer();
  }
  const changed = await request(path, { headers: { Range: 'bytes=0-99', 'If-Range': '"different-version"' } });
  assert.equal(changed.status, 200); assert.deepEqual(Buffer.from(await changed.arrayBuffer()), bytes);
  const parts = []; let rangeRequests = 0;
  await downloadVerified(file, { fetcher: (path, options) => { if (options.headers?.Range) rangeRequests++; return request(path, options); }, write: async part => parts.push(part) });
  assert.equal(rangeRequests, Math.ceil(bytes.length / DOWNLOAD_BLOCK_BYTES)); assert.deepEqual(Buffer.concat(parts), bytes);
  console.log(JSON.stringify({ result: 'passed', bytes: bytes.length, rangeRequests, cases: ['HEAD', 'exact/open/suffix ranges', 'invalid ranges 416', 'If-Range version mismatch', 'parallel verified round trip'] }));
} finally {
  const response = await request(`/api/transfers/${id}`, { method: 'DELETE' });
  if (!response.ok) throw Error(`Download fixture cleanup failed: ${response.status}`);
  await response.text();
}
