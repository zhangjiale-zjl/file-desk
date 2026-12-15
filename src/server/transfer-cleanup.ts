export type Cleanup = {
  id: string; name: string; createdAt: string; localState: 'done';
  remoteState: 'pending' | 'running' | 'retrying' | 'done';
  attempts: number; nextAttemptAt: number; error: string; startedAt?: number; needsCompaction?: boolean;
};
const key = (id: string) => `cancelled/${id}.json`;
const leaseMs = 45_000;

async function readJson(bucket: R2Bucket, name: string): Promise<any> {
  return (await bucket.get(name))?.json();
}
function normalize(raw: any, id: string): Cleanup {
  let state: Cleanup['remoteState'] = raw?.purged === true ? 'done' : ['pending', 'running', 'retrying', 'done'].includes(raw?.remoteState) ? raw.remoteState : 'pending';
  if (state === 'running' && (!raw.startedAt || raw.startedAt + leaseMs <= Date.now())) state = 'pending';
  return { id, name: typeof raw?.name === 'string' ? raw.name : '已取消内容', createdAt: raw?.createdAt ?? raw?.cancelledAt ?? (raw?.purged === true ? '' : new Date().toISOString()), localState: 'done', remoteState: state, attempts: Number.isSafeInteger(raw?.attempts) ? raw.attempts : 0, nextAttemptAt: Number.isFinite(raw?.nextAttemptAt) ? raw.nextAttemptAt : 0, error: typeof raw?.error === 'string' ? raw.error : '', ...(raw?.startedAt ? { startedAt: raw.startedAt } : {}) };
}
async function read(bucket: R2Bucket, id: string) {
  const object = await bucket.get(key(id));
  if (!object) return null;
  const raw = await object.json<{ purged?: boolean }>();
  return { value: normalize(raw, id), etag: object.etag, compacted: raw.purged === true };
}
function write(bucket: R2Bucket, value: Cleanup, etag?: string) {
  // A completed job retains only the cancellation fence, without task metadata.
  const done = value.remoteState === 'done';
  return bucket.put(key(value.id), JSON.stringify(done ? { purged: true } : value), { onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' }, customMetadata: done ? { purged: 'true' } : { cleanup: JSON.stringify(value) } });
}

export async function queueCancellation(bucket: R2Bucket, id: string, dirty = false): Promise<Cleanup> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const previous = await read(bucket, id);
    if (previous && !dirty) return previous.value;
    let value = previous?.compacted ? undefined : previous?.value;
    if (!value) {
      const [session, completed] = await Promise.all([readJson(bucket, `sessions/${id}.json`), readJson(bucket, `completed/${id}.json`)]);
      value = normalize({ name: session?.name ?? completed?.name, createdAt: new Date().toISOString() }, id);
    }
    value = { ...value, remoteState: 'pending', nextAttemptAt: 0, error: '' };
    if (await write(bucket, value, previous?.etag)) return value;
  }
  throw new Error('Unable to record cancellation');
}

export async function retryCancellation(bucket: R2Bucket, id: string): Promise<Cleanup | null> {
  const previous = await read(bucket, id);
  if (!previous || ['done', 'running'].includes(previous.value.remoteState)) return previous?.value ?? null;
  const value = { ...previous.value, remoteState: 'pending' as const, nextAttemptAt: 0, error: '' };
  if (await write(bucket, value, previous.etag)) return value;
  return (await read(bucket, id))?.value ?? null;
}

export async function cleanupStatuses(bucket: R2Bucket): Promise<Cleanup[]> {
  const jobs: Cleanup[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: 'cancelled/', limit: 1000, cursor, include: ['customMetadata'] } as R2ListOptions);
    for (const object of page.objects) {
      const id = object.key.slice('cancelled/'.length, -'.json'.length);
      if (!/^[0-9a-f-]{36}$/.test(id)) continue;
      const raw = object.customMetadata?.purged === 'true' ? { purged: true } : object.customMetadata?.cleanup ? JSON.parse(object.customMetadata.cleanup) : await readJson(bucket, object.key);
      const value = normalize(raw, id);
      jobs.push({ ...value, ...(value.remoteState === 'done' && raw?.purged !== true ? { needsCompaction: true } : {}) });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export function visibleCleanups(jobs: Cleanup[]) {
  return jobs.filter(job => job.remoteState !== 'done');
}

async function purgeBatch(bucket: R2Bucket, id: string) {
  const session = await readJson(bucket, `sessions/${id}.json`);
  if (session?.multipartId) {
    try { await bucket.resumeMultipartUpload(`data/${id}`, session.multipartId).abort(); }
    catch (error) { if (!/does not exist|NoSuchUpload|already (completed|aborted)|not found|10024/i.test(error instanceof Error ? error.message : String(error))) throw error; }
  }
  await bucket.delete([`sessions/${id}.json`, `data/${id}`, `completed/${id}.json`]);
  const page = await bucket.list({ prefix: `staging/${id}/`, limit: 500 });
  if (page.objects.length) await bucket.delete(page.objects.map(object => object.key));
  return !page.truncated;
}

export async function cleanCancelledTransfer(bucket: R2Bucket, id: string): Promise<void> {
  const deadline = Date.now() + 18_000;
  for (let pass = 0; pass < 4 && Date.now() < deadline; pass++) {
    const current = await read(bucket, id);
    if (!current) return;
    if (current.value.remoteState === 'done') {
      if (current.compacted || await write(bucket, current.value, current.etag)) return;
      continue;
    }
    if (current.value.remoteState === 'running' || current.value.nextAttemptAt > Date.now()) return;
    const running: Cleanup = { ...current.value, remoteState: 'running', attempts: current.value.attempts + 1, startedAt: Date.now(), error: '' };
    const claim = await write(bucket, running, current.etag);
    if (!claim) return;
    let result: Cleanup;
    try {
      const complete = await purgeBatch(bucket, id);
      result = { ...running, remoteState: complete ? 'done' : 'pending', nextAttemptAt: 0 };
    } catch {
      result = { ...running, remoteState: 'retrying', nextAttemptAt: Date.now() + Math.min(60_000, 5_000 * 2 ** Math.min(running.attempts - 1, 4)), error: '服务端清理未完成，将自动重试。' };
    }
    // A late upload changes the marker's ETag and must receive another cleanup pass.
    if (!await write(bucket, result, claim.etag)) continue;
    if (result.remoteState === 'done') return;
    const delay = Math.max(0, result.nextAttemptAt - Date.now());
    if (Date.now() + delay >= deadline || pass === 3) return;
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  }
}
