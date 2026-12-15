import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { batchDelete } from '../src/desk/batch-delete.mjs';

const base = process.argv.find(value => value.startsWith('--base='))?.slice(7) ?? 'http://127.0.0.1:5187';
const ids = [];
const request = async (path, options = {}) => {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(base + path, { ...options, signal: AbortSignal.timeout(30_000) });
    if (![429, 503].includes(response.status) || attempt >= 4) return response;
    await response.text();
    await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt));
  }
};
const json = async (path, options) => { const response = await request(path, options), text = await response.text(); assert.ok(response.ok, `${path}: ${response.status} ${text}`); return JSON.parse(text); };
const post = (path, body) => json(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
try {
  const files = [];
  for (const name of ['批量删除验证.log', '批量删除验证.zip', '批量删除验证.txt']) {
    const id = randomUUID(), bytes = Buffer.from(`delete fixture: ${name}\n`);
    ids.push(id);
    const file = { id, name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), direction: 'to-internal' };
    await post('/api/transfers', file);
    await json(`/api/transfers/${id}/direct`, { method: 'PUT', body: bytes });
    const result = await post(`/api/transfers/${id}/complete`, {});
    assert.equal(result.complete, true); files.push(file);
  }
  const result = await batchDelete(files, file => json(`/api/files/${file.id}`, { method: 'DELETE' }));
  assert.equal(result.deleted.length, 3); assert.deepEqual(result.failed, []);
  for (const file of files) {
    assert.equal((await json(`/api/files/${file.id}`, { method: 'DELETE' })).deleted, true);
    for (const action of ['download', 'checksum']) {
      const response = await request(`/api/files/${file.id}/${action}`); assert.equal(response.status, 404); await response.text();
    }
    const late = await request(`/api/transfers/${file.id}/complete`, { method: 'POST' }); assert.equal(late.status, 410); await late.text();
  }
  const id = randomUUID(), bytes = Buffer.from('temporary chunk fixture'); ids.push(id);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await post('/api/transfers', { id, name: '临时分片删除验证.log', size: bytes.length, sha256, direction: 'to-external' });
  const options = { method: 'PUT', headers: { 'X-Chunk-Sha256': sha256 }, body: bytes };
  await json(`/api/transfers/${id}/chunks/0`, options);
  assert.equal((await json(`/api/files/${id}`, { method: 'DELETE' })).cleanup.id, id);
  const late = await request(`/api/transfers/${id}/chunks/0`, options); assert.equal(late.status, 410); await late.text();
  const listed = await json('/api/files'); assert.ok(!listed.files.some(file => ids.includes(file.id)));
  for (let attempt = 0; ; attempt++) {
    const { cleanups } = await json('/api/cleanups');
    assert.ok(cleanups.every(job => job.remoteState !== 'done'), 'completed jobs must be absent from cleanup output');
    const unfinished = cleanups.filter(job => ids.includes(job.id) && job.remoteState !== 'done');
    if (!unfinished.length) break;
    assert.ok(attempt < 60, 'cleanup must finish');
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  console.log(JSON.stringify({ result: 'passed', deletedFiles: 3, cases: ['batch deletion', 'idempotent retry', 'download/checksum 404', 'late completion/chunk 410', 'durable cleanup completion'] }));
} finally {
  for (const id of ids) await json(`/api/transfers/${id}`, { method: 'DELETE' });
}
