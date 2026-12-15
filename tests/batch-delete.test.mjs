import test from 'node:test';
import assert from 'node:assert/strict';
import { batchDelete } from '../src/desk/batch-delete.mjs';

test('deletion is limited to three requests and reports completion once per file', async () => {
  const files = Array.from({ length: 8 }, (_, id) => ({ id: String(id) }));
  let active = 0, peak = 0;
  const progress = [];
  const result = await batchDelete(files, async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
  }, (completed, total) => progress.push([completed, total]));
  assert.equal(peak, 3); assert.equal(active, 0);
  assert.deepEqual(result, { deleted: files, failed: [] });
  assert.deepEqual(progress, files.map((_, i) => [i + 1, 8]));
});

test('partial failures preserve file details and retry only failed items', async () => {
  const files = [{ id: 'a', name: '日志.log' }, { id: 'b', name: '压缩包.zip' }, { id: 'c', name: '文字.txt' }];
  const calls = [];
  const result = await batchDelete(files, async file => { calls.push(file.id); if (file.id === 'b') throw Error('服务器暂时不可用'); });
  assert.deepEqual(result.deleted, [files[0], files[2]]);
  assert.deepEqual(result.failed, [{ file: files[1], error: '服务器暂时不可用' }]);
  const retry = await batchDelete(result.failed.map(item => item.file), async file => { calls.push(file.id); });
  assert.deepEqual(retry, { deleted: [files[1]], failed: [] });
  assert.deepEqual(calls, ['a', 'b', 'c', 'b']);
});

test('duplicate selections are deleted once and an empty selection makes no requests', async () => {
  const calls = [], file = { id: 'a' };
  const remove = async item => { calls.push(item.id); };
  assert.deepEqual(await batchDelete([file, file], remove), { deleted: [file], failed: [] });
  assert.deepEqual(await batchDelete([], remove), { deleted: [], failed: [] });
  assert.deepEqual(calls, ['a']);
});
