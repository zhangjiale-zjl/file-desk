import assert from 'node:assert/strict';
import test from 'node:test';
import { queueCancellation, cleanCancelledTransfer, cleanupStatuses, retryCancellation, visibleCleanups } from '../src/server/transfer-cleanup.ts';
import { handleTransferRequest } from '../src/server/transfer-server.ts';

const id = 'ed5fa32d-572b-48c8-8c33-5cbe24958d6b';
const marker = `cancelled/${id}.json`;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

class Bucket {
  objects = new Map();
  version = 0;
  aborts = 0;
  failDelete = false;
  deleteGate;
  async put(key, value, options = {}) {
    const old = this.objects.get(key), conditional = options.onlyIf;
    if (conditional?.etagMatches && old?.etag !== conditional.etagMatches || conditional?.etagDoesNotMatch === '*' && old) return null;
    const entry = { key, body: String(value), etag: String(++this.version), customMetadata: options.customMetadata ?? {} };
    this.objects.set(key, entry);
    return { ...entry };
  }
  async get(key) { const entry = this.objects.get(key); return entry ? { ...entry, json: async () => JSON.parse(entry.body) } : null; }
  async head(key) { return this.objects.get(key) ?? null; }
  async delete(keys) {
    if (this.deleteGate) await this.deleteGate;
    if (this.failDelete) throw new Error('Temporary storage failure');
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
  async list({ prefix, cursor, limit = 1000 }) {
    const all = [...this.objects.values()].filter(entry => entry.key.startsWith(prefix) && (!cursor || entry.key > cursor)).sort((a, b) => a.key.localeCompare(b.key));
    const objects = all.slice(0, limit);
    return { objects, truncated: all.length > limit, cursor: objects.at(-1)?.key };
  }
  resumeMultipartUpload() { return { abort: async () => { this.aborts++; } }; }
}
const fixture = async (chunks = 1) => {
  const bucket = new Bucket();
  await bucket.put(`sessions/${id}.json`, JSON.stringify({ name: 'fixture.log', multipartId: 'multipart-test' }));
  await bucket.put(`data/${id}`, 'bytes');
  await bucket.put(`completed/${id}.json`, '{}', { customMetadata: { record: JSON.stringify({ id, createdAt: '2026-11-14', name: 'fixture.log' }) } });
  for (let index = 0; index < chunks; index++) await bucket.put(`staging/${id}/${String(index).padStart(6, '0')}`, 'chunk');
  return bucket;
};
const status = async bucket => (await cleanupStatuses(bucket)).find(job => job.id === id);
const flush = async () => { for (let index = 0; index < 100; index++) await Promise.resolve(); };

test('delete acknowledges before storage cleanup and immediately hides cancelled files', async () => {
  const bucket = await fixture(), gate = deferred(), tasks = [];
  bucket.deleteGate = gate.promise;
  try {
    const response = await handleTransferRequest(new Request(`https://fixture.test/api/files/${id}`, { method: 'DELETE' }), bucket, { waitUntil: task => tasks.push(task) });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).cleanup.name, 'fixture.log');
    assert.ok(await bucket.head(`data/${id}`), 'cleanup is blocked while the response has completed');
    const listed = await handleTransferRequest(new Request('https://fixture.test/api/files'), bucket, { waitUntil: task => tasks.push(task) });
    assert.deepEqual((await listed.json()).files, []);
  } finally { gate.resolve(); await Promise.all(tasks); }
  assert.equal((await status(bucket)).remoteState, 'done');
  assert.deepEqual([...bucket.objects.keys()], [marker]);
  assert.deepEqual(await (await bucket.get(marker)).json(), { purged: true });
  assert.deepEqual((await bucket.head(marker)).customMetadata, { purged: 'true' });
  assert.deepEqual(visibleCleanups(await cleanupStatuses(bucket)), []);
});

test('large staging cleanup is paginated and aborts the multipart upload', async () => {
  const bucket = await fixture(1103);
  await queueCancellation(bucket, id);
  await cleanCancelledTransfer(bucket, id);
  assert.equal(bucket.aborts, 1);
  assert.equal((await status(bucket)).remoteState, 'done');
  assert.deepEqual([...bucket.objects.keys()], [marker]);
});

test('storage failures persist retries and resume in a later request', async context => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const bucket = await fixture();
  await queueCancellation(bucket, id); bucket.failDelete = true;
  const running = cleanCancelledTransfer(bucket, id);
  await flush(); context.mock.timers.tick(5000); await flush(); context.mock.timers.tick(10000); await flush();
  await running;
  const failed = await status(bucket);
  assert.equal(failed.remoteState, 'retrying'); assert.equal(failed.attempts, 3);
  assert.ok(failed.nextAttemptAt > Date.now());
  await cleanCancelledTransfer(bucket, id);
  assert.equal((await status(bucket)).attempts, 3, 'retry delay is respected');
  bucket.failDelete = false;
  context.mock.timers.tick(20000);
  await cleanCancelledTransfer(bucket, id);
  assert.equal((await status(bucket)).remoteState, 'done');
});

test('a late upload changes the cleanup claim and its bytes are removed', async () => {
  const bucket = await fixture(), gate = deferred();
  await queueCancellation(bucket, id); bucket.deleteGate = gate.promise;
  const running = cleanCancelledTransfer(bucket, id);
  await flush(); assert.equal((await status(bucket)).remoteState, 'running');
  await bucket.put(`staging/${id}/late`, 'late chunk');
  await queueCancellation(bucket, id, true);
  gate.resolve(); await running;
  assert.equal((await status(bucket)).remoteState, 'done');
  assert.deepEqual([...bucket.objects.keys()], [marker]);
});

test('concurrent workers share a conditional claim; stale leases and legacy markers resume', async () => {
  const bucket = await fixture(); await queueCancellation(bucket, id);
  await Promise.all([cleanCancelledTransfer(bucket, id), cleanCancelledTransfer(bucket, id)]);
  assert.equal(bucket.aborts, 1); assert.equal((await status(bucket)).remoteState, 'done');
  const value = { ...(await status(bucket)), remoteState: 'running', startedAt: Date.now() - 50000 };
  await bucket.put(marker, JSON.stringify(value), { customMetadata: { cleanup: JSON.stringify(value) } });
  assert.equal((await cleanupStatuses(bucket))[0].remoteState, 'pending');
  await cleanCancelledTransfer(bucket, id); assert.equal((await status(bucket)).remoteState, 'done');
  await bucket.put(marker, JSON.stringify({ id, cancelledAt: new Date().toISOString() }));
  assert.equal((await retryCancellation(bucket, id)).remoteState, 'pending');
  await cleanCancelledTransfer(bucket, id); assert.equal((await status(bucket)).remoteState, 'done');
});

test('completed records are removed from API output and legacy task metadata is erased', async () => {
  const bucket = await fixture();
  await queueCancellation(bucket, id); await cleanCancelledTransfer(bucket, id);
  const legacy = { id, name: 'fixture.log', remoteState: 'done', createdAt: '2026-11-14', completedAt: '2026-11-14', error: 'legacy detail', attempts: 3 };
  await bucket.put(marker, JSON.stringify(legacy), { customMetadata: { cleanup: JSON.stringify(legacy) } });
  const tasks = [];
  const response = await handleTransferRequest(new Request('https://fixture.test/api/cleanups'), bucket, { waitUntil: task => tasks.push(task) });
  assert.deepEqual((await response.json()).cleanups, []);
  await Promise.all(tasks);
  assert.deepEqual(await (await bucket.get(marker)).json(), { purged: true });
  assert.deepEqual((await bucket.head(marker)).customMetadata, { purged: 'true' });
  const files = await handleTransferRequest(new Request('https://fixture.test/api/files'), bucket);
  assert.deepEqual((await files.json()).cleanups, []);
});

test('completed cancellation fences reject late writes without retaining a cleanup record', async () => {
  const bucket = await fixture();
  await queueCancellation(bucket, id); await cleanCancelledTransfer(bucket, id);
  const repeated = await handleTransferRequest(new Request(`https://fixture.test/api/files/${id}`, { method: 'DELETE' }), bucket);
  assert.equal(repeated.status, 202); assert.equal((await repeated.json()).cleanup.remoteState, 'done');
  assert.deepEqual(visibleCleanups(await cleanupStatuses(bucket)), []);
  const late = await handleTransferRequest(new Request(`https://fixture.test/api/transfers/${id}/complete`, { method: 'POST' }), bucket);
  assert.equal(late.status, 410);
  assert.deepEqual(visibleCleanups(await cleanupStatuses(bucket)), []);
  assert.deepEqual([...bucket.objects.keys()], [marker]);
  assert.deepEqual(await (await bucket.get(marker)).json(), { purged: true });
});

test('legacy metadata compaction cannot overwrite a concurrent cleanup request', async () => {
  const bucket = await fixture();
  const legacy = { id, name: 'fixture.log', remoteState: 'done' };
  await bucket.put(marker, JSON.stringify(legacy), { customMetadata: { cleanup: JSON.stringify(legacy) } });
  const originalPut = bucket.put.bind(bucket), gate = deferred(), entered = deferred();
  let held = false;
  bucket.put = async (key, value, options) => {
    if (!held && key === marker && value === '{"purged":true}') { held = true; entered.resolve(); await gate.promise; }
    return originalPut(key, value, options);
  };
  const running = cleanCancelledTransfer(bucket, id);
  await entered.promise;
  await queueCancellation(bucket, id, true);
  gate.resolve(); await running;
  assert.deepEqual([...bucket.objects.keys()], [marker]);
  assert.deepEqual(await (await bucket.get(marker)).json(), { purged: true });
});
