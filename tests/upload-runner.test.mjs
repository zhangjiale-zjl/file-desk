import assert from 'node:assert/strict';
import test from 'node:test';
import { abortable } from '../src/shared/abortable.mjs';
import { UploadRunner } from '../src/upload/upload-runner.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const bounded = promise => Promise.race([promise, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Queue did not release promptly')), 300); timer.unref(); })]);

test('pausing an unresponsive upload lets new content run immediately', async () => {
  const jobs = [{ key: 'image', state: 'queued' }, { key: 'new-text', state: 'queued' }];
  let rejectOld;
  const runner = new UploadRunner({
    next: () => jobs.find(job => job.state === 'queued'), key: job => job.key,
    run: async job => {
      job.state = 'running';
      if (job.key === 'image') await new Promise((_, reject) => { rejectOld = reject; });
      else job.state = 'done';
    },
    onError: (job, error, signal) => { if (!signal.aborted) job.state = 'error'; },
  });
  const active = runner.kick(); await tick();
  jobs[0].state = 'paused'; runner.abort('image');
  await bounded(active);
  assert.equal(jobs[0].state, 'paused');
  assert.equal(jobs[1].state, 'done');
  rejectOld(new Error('late network rejection')); await tick();
  assert.equal(runner.active, null);
});

test('rapid pause and resume retains the queued retry', async () => {
  const job = { key: 'image', state: 'queued' };
  let attempts = 0;
  const runner = new UploadRunner({
    next: () => job.state === 'queued' ? job : undefined, key: item => item.key,
    run: async item => { item.state = 'running'; if (++attempts === 1) await new Promise(() => {}); else item.state = 'done'; },
    onError: (item, error, signal) => { if (!signal.aborted) item.state = 'error'; },
  });
  const active = runner.kick(); await tick();
  job.state = 'paused'; runner.abort(job.key);
  job.state = 'queued'; runner.kick();
  await bounded(active);
  assert.equal(attempts, 2); assert.equal(job.state, 'done');
});

test('cancelling a pending operation does not wait for its network result', async () => {
  const controller = new AbortController();
  const operation = abortable(new Promise(() => {}), controller.signal);
  controller.abort(new DOMException('Cancelled', 'AbortError'));
  await assert.rejects(bounded(operation), { name: 'AbortError' });
});

test('a failed attempt aborts its remaining work before the next upload', async () => {
  const jobs = [{ key: 'failed-image', state: 'queued' }, { key: 'next', state: 'queued' }];
  let failedSignal;
  const runner = new UploadRunner({
    next: () => jobs.find(job => job.state === 'queued'), key: job => job.key,
    run: async (job, signal) => {
      job.state = 'running';
      if (job.key === 'failed-image') { failedSignal = signal; throw new Error('connection failed'); }
      assert.equal(failedSignal.aborted, true); job.state = 'done';
    },
    onError: job => { job.state = 'error'; },
  });
  await runner.kick(); assert.equal(jobs[0].state, 'error'); assert.equal(jobs[1].state, 'done');
});
