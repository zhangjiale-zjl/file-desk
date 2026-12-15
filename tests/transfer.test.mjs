import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { deflateRawSync, deflateSync } from 'node:zlib';

// For a private deployed Site, a caller may supply its existing service access
// header on stdin. Credentials stay in memory and are never included in output.
const args = process.argv.slice(2);
const base = args.find(arg => arg.startsWith('--base='))?.slice(7) ?? 'http://127.0.0.1:5185';
async function readAuthentication() {
  console.log('Ready for private test headers on stdin (input is hidden).');
  return JSON.parse(await new Promise(resolve => {
    let value = ''; process.stdin.setEncoding('utf8');
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on('data', function onData(chunk) {
      value += chunk;
      if (value.includes('\n') || value.includes('\r')) {
        process.stdin.off('data', onData);
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.pause(); resolve(value.trim());
      }
    });
    process.stdin.resume();
  }));
}
const authentication = args.includes('--auth-stdin') ? await readAuthentication() : {};
const bytesPerChunk = 96_000;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const created = [];
let chunkRequests = 0, maximumChunkBody = 0, directRequests = 0, maximumDirectBody = 0;
async function request(path, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(base + path, { ...init, headers: { ...authentication, ...init.headers }, signal: AbortSignal.timeout(120_000) });
    if (![429, 503].includes(response.status) || attempt >= 4) return response;
    await response.text();
    await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
  }
}
async function json(path, init = {}, status = init.method === 'DELETE' ? 202 : 200) {
  const response = await request(path, init);
  const body = await response.text();
  assert.equal(response.status, status, `${path}: ${body.slice(0, 500)}`);
  return JSON.parse(body);
}
const post = (path, data, status = 200) => json(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }, status);
async function start(name, bytes, direction = 'to-external', hash = sha(bytes), metadata = {}) {
  const data = { id: randomUUID(), name, size: bytes.length, sha256: hash, direction, ...metadata };
  const session = await post('/api/transfers', data, 201);
  created.push(session.id);
  const repeated = await post('/api/transfers', data);
  assert.equal(repeated.id, session.id, 'creation must be idempotent');
  return session;
}
async function send(session, bytes, index, expected = 200, hash) {
  const part = bytes.subarray(index * bytesPerChunk, (index + 1) * bytesPerChunk);
  chunkRequests++; maximumChunkBody = Math.max(maximumChunkBody, part.length);
  assert.ok(part.length < 100_000);
  return json(`/api/transfers/${session.id}/chunks/${index}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': hash ?? sha(part) }, body: part }, expected);
}
async function upload(session, bytes) {
  if (session.uploadMode === 'direct' && bytes.length) await direct(session, bytes);
  for (let group = 1; group <= session.groupCount; group++) {
    const first = (group - 1) * 64, last = Math.min(group * 64, session.chunkCount);
    for (let index = first; index < last; index += 3) await Promise.all(Array.from({ length: Math.min(3, last - index) }, (_, offset) => send(session, bytes, index + offset)));
    await post(`/api/transfers/${session.id}/assemble`, { partNumber: group });
    await post(`/api/transfers/${session.id}/assemble`, { partNumber: group });
  }
  return post(`/api/transfers/${session.id}/complete`, {});
}
async function direct(session, bytes, expected = 200) {
  directRequests++; maximumDirectBody = Math.max(maximumDirectBody, bytes.length);
  return json(`/api/transfers/${session.id}/direct`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes }, expected);
}
async function assertDownload(session, bytes) {
  const response = await request(`/api/files/${session.id}/download`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.ok(response.headers.get('content-disposition')?.includes('attachment;'));
  assert.equal(response.headers.get('x-file-sha256'), sha(bytes));
  const downloaded = Buffer.from(await response.arrayBuffer());
  assert.equal(downloaded.length, bytes.length);
  assert.deepEqual(downloaded, bytes);
  assert.equal(sha(downloaded), sha(bytes));
}
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const value of bytes) { crc ^= value; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(bytes) {
  const filename = Buffer.from('binary.dat'), compressed = deflateRawSync(bytes), crc = crc32(bytes);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(filename.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(filename.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + filename.length, 12); end.writeUInt32LE(local.length + filename.length + compressed.length, 16);
  return Buffer.concat([local, filename, compressed, central, filename, end]);
}
function png() {
  const width = 320, height = 240, rows = randomBytes((width * 4 + 1) * height);
  for (let row = 0; row < height; row++) rows[row * (width * 4 + 1)] = 0;
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const chunk = (name, bytes) => {
    const type = Buffer.from(name), length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length); checksum.writeUInt32BE(crc32(Buffer.concat([type, bytes])));
    return Buffer.concat([length, type, bytes, checksum]);
  };
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
try {
  if (!args.includes('--clipboard-only') && !args.includes('--cancel-only') && !args.includes('--direct-only')) {
  const log = Buffer.from('2026-10-31 12:00:00 ERROR 中文日志，保留原始换行\r\n'.repeat(25000));
  const session = await start(`验证日志-${Date.now()}.log`, log);
  await send(session, log, 0, 422, '0'.repeat(64));
  await post(`/api/transfers/${session.id}/assemble`, { partNumber: 1 }, 409);
  await send(session, log, 1); await send(session, log, 0); await send(session, log, 0);
  const status = await json(`/api/transfers/${session.id}`);
  assert.ok(status.received.includes(0) && status.received.includes(1), 'out-of-order and repeated chunks must resume safely');
  const oversized = Buffer.alloc(100_000);
  await json(`/api/transfers/${session.id}/chunks/2`, { method: 'PUT', headers: { 'X-Chunk-Sha256': sha(oversized) }, body: oversized }, 413);
  await upload(session, log); await assertDownload(session, log);
  await post(`/api/transfers/${session.id}/complete`, {});
  console.log(JSON.stringify({ case: 'UTF-8 log round trip, retry, missing/corrupt/oversize chunks', bytes: log.length, sha256: sha(log), passed: true }));

  const archive = zip(randomBytes(7_000_123));
  const archiveSession = await start(`验证压缩包-${Date.now()}.zip`, archive, 'to-internal');
  await upload(archiveSession, archive); await assertDownload(archiveSession, archive);
  assert.equal(archiveSession.uploadMode, 'direct');
  console.log(JSON.stringify({ case: 'ZIP whole-file direct upload and round trip', bytes: archive.length, sha256: sha(archive), passed: true }));

  const empty = Buffer.alloc(0), emptySession = await start('空日志.log', empty);
  await upload(emptySession, empty); await assertDownload(emptySession, empty);
  const invalid = randomBytes(96_013), invalidSession = await start('完整校验失败.log', invalid, 'to-external', 'f'.repeat(64));
  for (let index = 0; index < invalidSession.chunkCount; index++) await send(invalidSession, invalid, index);
  await post(`/api/transfers/${invalidSession.id}/assemble`, { partNumber: 1 });
  await post(`/api/transfers/${invalidSession.id}/complete`, {}, 422);
  const list = await json('/api/files');
  assert.equal(list.files.find(file => file.id === archiveSession.id).direction, 'to-internal');
  assert.equal(list.files.find(file => file.id === session.id).direction, 'to-external');
  assert.ok(!list.files.some(file => file.id === invalidSession.id), 'unverified files must not be downloadable');
  console.log(JSON.stringify({ case: 'empty files, both directions, full-file corruption rejection', passed: true }));
  }
  if (!args.includes('--cancel-only') && !args.includes('--direct-only')) {
  const text = Buffer.from('剪贴板文字校验\r\n  保留缩进\t和换行 😀\n'.repeat(4000));
  const textSession = await start(`粘贴文字验证-${Date.now()}.txt`, text, 'to-external', sha(text), { contentKind: 'text', mime: 'text/plain;charset=utf-8' });
  await upload(textSession, text); await assertDownload(textSession, text);
  const image = png();
  assert.ok(image.length > 100_000, 'image must exceed the internal-to-external chunk limit');
  const imageSession = await start(`粘贴图片验证-${Date.now()}.png`, image, 'to-internal', sha(image), { contentKind: 'image', mime: 'image/png' });
  await upload(imageSession, image); await assertDownload(imageSession, image);
  const updated = await json('/api/files');
  assert.equal(updated.files.find(file => file.id === textSession.id).contentKind, 'text');
  assert.equal(updated.files.find(file => file.id === imageSession.id).mime, 'image/png');
  await post('/api/transfers', { name: '无效图片.svg', size: 0, sha256: sha(Buffer.alloc(0)), direction: 'to-external', contentKind: 'image', mime: 'image/svg+xml' }, 400);
  console.log(JSON.stringify({ case: 'clipboard text and PNG round trips with metadata', textBytes: text.length, imageBytes: image.length, imageChunks: imageSession.chunkCount, passed: true }));
  }
  if (!args.includes('--clipboard-only') && !args.includes('--direct-only')) {
    const interrupted = png();
    const cancelled = await start(`取消上传验证-${Date.now()}.png`, interrupted, 'to-external', sha(interrupted), { contentKind: 'image', mime: 'image/png' });
    await send(cancelled, interrupted, 0); await send(cancelled, interrupted, 1);
    let page = await json('/api/transfers');
    assert.ok(page.transfers.some(item => item.id === cancelled.id), 'unfinished image must be visible after page refresh');
    const cancellation = await json(`/api/transfers/${cancelled.id}`, { method: 'DELETE' });
    assert.equal(cancellation.cancelled, true); assert.equal(cancellation.cleanup.id, cancelled.id);
    await json(`/api/transfers/${cancelled.id}`, { method: 'DELETE' });
    await json(`/api/transfers/${cancelled.id}`, {}, 410);
    await send(cancelled, interrupted, 2, 410);
    await post(`/api/transfers/${cancelled.id}/assemble`, { partNumber: 1 }, 410);
    await post(`/api/transfers/${cancelled.id}/complete`, {}, 410);
    await post('/api/transfers', { id: cancelled.id, name: cancelled.name, size: interrupted.length, sha256: sha(interrupted), direction: 'to-external', contentKind: 'image', mime: 'image/png' }, 410);
    page = await json('/api/transfers'); assert.ok(!page.transfers.some(item => item.id === cancelled.id));
    const earlyId = randomUUID(); created.push(earlyId);
    await json(`/api/transfers/${earlyId}`, { method: 'DELETE' });
    await post('/api/transfers', { id: earlyId, name: '延迟创建.txt', size: 0, sha256: sha(Buffer.alloc(0)), direction: 'to-external' }, 410);
    const following = Buffer.from('取消图片后，新的内容可以继续发送。');
    const next = await start(`取消后继续-${Date.now()}.txt`, following, 'to-external', sha(following), { contentKind: 'text' });
    await upload(next, following); await assertDownload(next, following);
    const completedListing = await json('/api/transfers');
    assert.ok(!completedListing.transfers.some(item => item.id === next.id), 'completed files must not appear as unfinished');
    const assembled = await start(`合并后取消-${Date.now()}.png`, interrupted, 'to-external', sha(interrupted), { contentKind: 'image', mime: 'image/png' });
    for (let index = 0; index < assembled.chunkCount; index++) await send(assembled, interrupted, index);
    await post(`/api/transfers/${assembled.id}/assemble`, { partNumber: 1 });
    await json(`/api/transfers/${assembled.id}`, { method: 'DELETE' });
    await post(`/api/transfers/${assembled.id}/complete`, {}, 410);
    console.log(JSON.stringify({ case: 'cancel partial image, reject late writes, cancel before create, cancel assembled data, send new content', passed: true }));
  }
  if (!args.includes('--clipboard-only') && !args.includes('--cancel-only')) {
    const bytes = randomBytes(12_345_678);
    const session = await start(`直接上传验证-${Date.now()}.log`, bytes, 'to-internal');
    assert.equal(session.uploadMode, 'direct'); assert.equal(session.chunkCount, 0); assert.equal(session.groupCount, 0);
    await post(`/api/transfers/${session.id}/complete`, {}, 409);
    await json(`/api/transfers/${session.id}/chunks/0`, { method: 'PUT', body: Buffer.alloc(0) }, 400);
    await post(`/api/transfers/${session.id}/assemble`, { partNumber: 1 }, 400);
    await direct(session, Buffer.alloc(0), 400);
    const corrupted = Buffer.from(bytes); corrupted[100] ^= 1;
    await direct(session, corrupted, 422);
    await post(`/api/transfers/${session.id}/complete`, {}, 409);
    assert.ok(!(await json('/api/files')).files.some(item => item.id === session.id), 'corrupt direct uploads must stay out of the download list');
    assert.equal((await json(`/api/transfers/${session.id}`)).directUploaded, false);
    await direct(session, bytes);
    assert.equal((await json(`/api/transfers/${session.id}`)).directUploaded, true, 'completed request bodies must survive a pause before final verification');
    await post(`/api/transfers/${session.id}/complete`, {}); await assertDownload(session, bytes);
    await post(`/api/transfers/${session.id}/complete`, {});
    const empty = Buffer.alloc(0), emptySession = await start('直接上传空文件.log', empty, 'to-internal');
    await upload(emptySession, empty); await assertDownload(emptySession, empty);
    const cancelled = await start(`取消直接上传-${Date.now()}.log`, bytes.subarray(0, 222_222), 'to-internal');
    await direct(cancelled, bytes.subarray(0, 222_222));
    await json(`/api/transfers/${cancelled.id}`, { method: 'DELETE' });
    await direct(cancelled, Buffer.alloc(0), 410);
    await post(`/api/transfers/${cancelled.id}/complete`, {}, 410);
    assert.ok(!(await json('/api/files')).files.some(item => item.id === cancelled.id));
    await post('/api/transfers', { name: '超出直接上传上限.log', size: 100_000_001, sha256: sha(bytes), direction: 'to-internal' }, 400);
    console.log(JSON.stringify({ case: '12 MB single-request upload, full SHA-256 rejection and retry, resumable verification, empty direct file, cancellation', bytes: bytes.length, sha256: sha(bytes), passed: true }));
  }
  console.log(JSON.stringify({ result: 'passed', chunkRequests, maximumChunkBody, directRequests, maximumDirectBody, chunkBodyLimit: 100_000 }));
} finally {
  for (const id of created) {
    try {
      const response = await request(`/api/files/${id}`, { method: 'DELETE' });
      if (![202, 404].includes(response.status)) console.error(`Test fixture cleanup returned ${response.status}`);
      if (response.status === 404) await request(`/api/transfers/${id}`, { method: 'DELETE' });
    } catch (error) { console.error(`Test fixture cleanup failed for ${id}: ${error.message}`); }
  }
}
