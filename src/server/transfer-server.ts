import { Sha256, hexBytes } from '../shared/sha256.mjs';
import { supportsImage } from '../shared/image-types.mjs';
import type { FileRecord } from '../shared/file-record';
import { cleanupStatuses, visibleCleanups, queueCancellation, retryCancellation, cleanCancelledTransfer } from './transfer-cleanup.ts';

export const CHUNK_BYTES = 96_000;
export const GROUP_CHUNKS = 64;
export const MAX_FILE_BYTES = 2 * 1024 ** 3;
export const MAX_DIRECT_BYTES = 100_000_000;
const JSON_LIMIT = 8_192;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const SESSION_MS = 6 * 24 * 3600 * 1000;

type Session = FileRecord & { multipartId: string | null };
class TransferError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
function fail(status: number, message: string): never { throw new TransferError(status, message); }
function downloadRange(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || !size || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }
  const offset = Number(match[1]), last = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(last) || offset >= size || last < offset) return null;
  return { offset, length: Math.min(last, size - 1) - offset + 1 };
}
const sessionKey = (id: string) => `sessions/${id}.json`;
const cancelKey = (id: string) => `cancelled/${id}.json`;
const dataKey = (id: string) => `data/${id}`;
const recordKey = (id: string) => `completed/${id}.json`;
const chunkKey = (id: string, index: number) => `staging/${id}/chunks/${String(index).padStart(8, '0')}`;
const groupKey = (id: string, part: number) => `staging/${id}/groups/${String(part).padStart(6, '0')}`;

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
async function readBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get('content-length'));
  if (declared > limit) fail(413, `单次请求内容不能超过 ${limit} 字节`);
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const buffers: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { await reader.cancel(); fail(413, `单次请求内容不能超过 ${limit} 字节`); }
      buffers.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const buffer of buffers) { bytes.set(buffer, offset); offset += buffer.length; }
  return bytes;
}
async function readJson(request: Request): Promise<any> {
  try { return JSON.parse(new TextDecoder().decode(await readBody(request, JSON_LIMIT))); }
  catch (error) { if (error instanceof TransferError) throw error; fail(400, '请求内容不是有效 JSON'); }
}
async function getJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const object = await bucket.get(key);
  return object ? object.json<T>() : null;
}
async function allObjects(bucket: R2Bucket, prefix: string) {
  const objects: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const options: R2ListOptions & { include: string[] } = { prefix, cursor, limit: 1000, include: ['customMetadata'] };
    const page = await bucket.list(options);
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}
async function getSession(bucket: R2Bucket, id: string): Promise<Session> {
  const session = await getJson<Session>(bucket, sessionKey(id));
  if (!session) fail(404, '上传任务不存在，请重新选择文件上传');
  if (Date.now() - Date.parse(session.createdAt) > SESSION_MS) fail(410, '上传任务已过期，请重新上传');
  return session;
}
function expectedChunkSize(session: Session, index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= session.chunkCount) fail(400, '分片序号无效');
  return Math.min(CHUNK_BYTES, session.size - index * CHUNK_BYTES);
}
async function hashStream(body: ReadableStream): Promise<string> {
  const digestConstructor = (crypto as unknown as { DigestStream?: new (algorithm: string) => WritableStream & { digest: Promise<ArrayBuffer> } }).DigestStream;
  if (digestConstructor) {
    const digest = new digestConstructor('SHA-256');
    await body.pipeTo(digest);
    return hexBytes(await digest.digest);
  }
  const hash = new Sha256();
  const reader = body.getReader();
  try {
    while (true) { const { value, done } = await reader.read(); if (done) break; hash.update(value); }
  } finally { reader.releaseLock(); }
  return hash.hex();
}
async function deleteStaging(bucket: R2Bucket, id: string) {
  const keys = (await allObjects(bucket, `staging/${id}/`)).map(object => object.key);
  for (let offset = 0; offset < keys.length; offset += 500) await bucket.delete(keys.slice(offset, offset + 500));
  return keys.length;
}
async function ensureActive(bucket: R2Bucket, id: string, cleanup: (id: string) => void) {
  if (await bucket.head(cancelKey(id))) {
    await queueCancellation(bucket, id, true);
    cleanup(id);
    fail(410, '上传任务已取消，请重新发送内容');
  }
}

// The owner-only Sites gate authenticates visitors and service tokens.
export async function handleTransferRequest(request: Request, bucket: R2Bucket | undefined, context?: { waitUntil(task: Promise<unknown>): void }): Promise<Response> {
  const background: Promise<unknown>[] = [];
  const cleanup = (id: string) => {
    const task = cleanCancelledTransfer(bucket!, id).catch(() => console.warn('File cleanup will resume on a later request'));
    if (context) context.waitUntil(task); else background.push(task);
  };
  try {
    if (!bucket) fail(503, '文件存储正在初始化，请稍后刷新');
    const url = new URL(request.url);
    if (!['GET', 'HEAD'].includes(request.method)) {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin) fail(403, '请从本站页面发起操作');
    }
    const path = url.pathname.replace(/\/$/, '');
    if (path === '/api/files' && request.method === 'GET') {
      const jobs = await cleanupStatuses(bucket);
      const cancelled = new Set(jobs.map(job => job.id));
      const objects = await allObjects(bucket, 'completed/');
      const files = objects.map(object => JSON.parse(object.customMetadata?.record ?? 'null')).filter(file => file && !cancelled.has(file.id));
      files.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const pending = jobs.find(job => job.remoteState !== 'done' && job.nextAttemptAt <= Date.now());
      if (pending) cleanup(pending.id);
      for (const job of jobs.filter(job => job.needsCompaction).slice(0, 10)) cleanup(job.id);
      return json({ files, cleanups: visibleCleanups(jobs), chunkSize: CHUNK_BYTES, maxFileSize: MAX_FILE_BYTES, maxDirectSize: MAX_DIRECT_BYTES });
    }
    if (path === '/api/cleanups' && request.method === 'GET') {
      const jobs = await cleanupStatuses(bucket);
      const pending = jobs.find(job => job.remoteState !== 'done' && job.nextAttemptAt <= Date.now());
      if (pending) cleanup(pending.id);
      for (const job of jobs.filter(job => job.needsCompaction).slice(0, 10)) cleanup(job.id);
      return json({ cleanups: visibleCleanups(jobs) });
    }
    const retry = path.match(/^\/api\/cleanups\/([^/]+)\/retry$/);
    if (retry && request.method === 'POST') {
      if (!ID.test(retry[1])) fail(404, '清理任务不存在');
      await readJson(request);
      const job = await retryCancellation(bucket, retry[1]);
      if (!job) fail(404, '清理任务不存在');
      cleanup(job.id);
      return json(job, 202);
    }
    if (path === '/api/transfers' && request.method === 'GET') {
      const options: R2ListOptions & { include: string[] } = { prefix: 'sessions/', limit: 100, cursor: url.searchParams.get('cursor') ?? undefined, include: ['customMetadata'] };
      const page = await bucket.list(options);
      const transfers: (FileRecord & { expired: boolean })[] = [];
      for (const object of page.objects) {
        const id = object.key.slice('sessions/'.length, -'.json'.length);
        if (await bucket.head(recordKey(id)) || await bucket.head(cancelKey(id))) continue;
        const source = object.customMetadata?.record ? JSON.parse(object.customMetadata.record) as Session : await getJson<Session>(bucket, object.key);
        if (!source) continue;
        const { multipartId, ...record } = source;
        transfers.push({ ...record, expired: Date.now() - Date.parse(record.createdAt) > SESSION_MS });
      }
      return json({ transfers, cursor: page.truncated ? page.cursor : null });
    }
    if (path === '/api/transfers' && request.method === 'POST') {
      const input = await readJson(request);
      if (!input || typeof input.name !== 'string' || !input.name.trim() || new TextEncoder().encode(input.name).length > 768) fail(400, '文件名无效或过长');
      if (!Number.isSafeInteger(input.size) || input.size < 0 || input.size > MAX_FILE_BYTES) fail(400, '单个文件大小需在 0 字节至 2 GiB 之间');
      if (typeof input.sha256 !== 'string' || !HASH.test(input.sha256)) fail(400, '文件 SHA-256 校验码无效');
      if (!['to-external', 'to-internal'].includes(input.direction)) fail(400, '请选择文件传输方向');
      const contentKind = input.contentKind ?? 'file';
      if (!['file', 'text', 'image'].includes(contentKind)) fail(400, '内容类型无效');
      if (contentKind === 'image' && !supportsImage(input.mime)) fail(400, '图片格式不受支持');
      const mime = contentKind === 'text' ? 'text/plain;charset=utf-8' : contentKind === 'image' ? input.mime : 'application/octet-stream';
      const cleanName = input.name.replace(/[\x00-\x1f\x7f/\\]/g, '-');
      if (input.id !== undefined && (typeof input.id !== 'string' || !ID.test(input.id))) fail(400, '上传任务编号无效');
      const id = input.id ?? crypto.randomUUID();
      await ensureActive(bucket, id, cleanup);
      const previousReady = await getJson<FileRecord>(bucket, recordKey(id));
      const previousSession = previousReady ?? await getJson<Session>(bucket, sessionKey(id));
      if (previousSession) {
        if (previousSession.sha256 !== input.sha256 || previousSession.size !== input.size || previousSession.direction !== input.direction || previousSession.name !== cleanName || (previousSession.contentKind ?? 'file') !== contentKind || previousSession.mime !== mime) fail(409, '上传任务内容不一致，请重新上传');
        if (previousReady) return json({ complete: true, file: previousReady });
        await getSession(bucket, id);
        return json({ ...previousSession, multipartId: undefined });
      }
      const uploadMode = input.direction === 'to-internal' ? 'direct' : 'chunked';
      if (uploadMode === 'direct' && input.size > MAX_DIRECT_BYTES) fail(400, '直接发送的单个文件最大支持 100 MB');
      const chunkCount = uploadMode === 'chunked' ? Math.ceil(input.size / CHUNK_BYTES) : 0;
      const session: Session = {
        id, name: cleanName, size: input.size, sha256: input.sha256,
        direction: input.direction, createdAt: new Date().toISOString(), chunkSize: CHUNK_BYTES,
        chunkCount, groupCount: Math.ceil(chunkCount / GROUP_CHUNKS), uploadMode, contentKind, mime, multipartId: null,
      };
      if (session.size && uploadMode === 'chunked') {
        const upload = await bucket.createMultipartUpload(dataKey(id), { httpMetadata: { contentType: 'application/octet-stream' } });
        session.multipartId = upload.uploadId;
      }
      const { multipartId: uploadId, ...summary } = session;
      try { await bucket.put(sessionKey(id), JSON.stringify(session), { customMetadata: { record: JSON.stringify(summary) } }); }
      catch (error) { if (session.multipartId) await bucket.resumeMultipartUpload(dataKey(id), session.multipartId).abort().catch(() => {}); throw error; }
      await ensureActive(bucket, id, cleanup);
      return json({ ...session, multipartId: undefined }, 201);
    }
    const match = path.match(/^\/api\/(transfers|files)\/([^/]+)(?:\/(chunks\/(\d+)|direct|assemble|complete|download|checksum))?$/);
    if (!match || !ID.test(match[2])) fail(404, '接口不存在');
    const [, resource, id, action, chunkIndex] = match;
    if (request.method === 'DELETE' && !action) {
      const job = await queueCancellation(bucket, id);
      cleanup(id);
      return json({ cancelled: true, deleted: true, cleanup: job }, 202);
    }
    if (resource === 'files') {
      if (await bucket.head(cancelKey(id))) fail(404, '文件已删除');
      const record = await getJson<FileRecord>(bucket, recordKey(id));
      if (!record) fail(404, '文件不存在或已删除');
      if (request.method === 'GET' && action === 'checksum') return json(record);
      if ((request.method === 'GET' || request.method === 'HEAD') && action === 'download') {
        const etag = `"${record.sha256}"`;
        const rangeHeader = request.method === 'GET' && (!request.headers.has('if-range') || request.headers.get('if-range') === etag) ? request.headers.get('range') : null;
        const range = rangeHeader ? downloadRange(rangeHeader, record.size) : undefined;
        if (rangeHeader && !range) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${record.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' } });
        const object = request.method === 'HEAD' ? await bucket.head(dataKey(id)) : await bucket.get(dataKey(id), range ? { range } : undefined);
        if (!object) fail(404, '文件内容不存在');
        if (object.size !== record.size) fail(422, '存储内容长度与文件记录不一致，请重新上传');
        const filename = encodeURIComponent(record.name).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
        const headers: Record<string, string> = {
          'Content-Type': 'application/octet-stream', 'Content-Length': String(range?.length ?? record.size),
          'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${filename}`,
          'X-File-Sha256': record.sha256, 'ETag': etag, 'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store, no-transform', 'X-Content-Type-Options': 'nosniff',
        };
        if (request.method === 'HEAD') delete headers['Content-Length'];
        if (range) headers['Content-Range'] = `bytes ${range.offset}-${range.offset + range.length - 1}/${record.size}`;
        const body = request.method === 'HEAD' || record.size === 0 ? null : (object as R2ObjectBody).body;
        return new Response(body, { status: range ? 206 : 200, headers });
      }
      fail(405, '不支持此操作');
    }
    await ensureActive(bucket, id, cleanup);
    const ready = await getJson<FileRecord>(bucket, recordKey(id));
    if (ready) return json({ complete: true, file: ready });
    const session = await getSession(bucket, id);
    const direct = session.uploadMode === 'direct';
    if (request.method === 'GET' && !action) {
      if (direct) return json({ ...session, multipartId: undefined, directUploaded: (await bucket.head(dataKey(id)))?.size === session.size, complete: false });
      const objects = await allObjects(bucket, `staging/${id}/`);
      const received = objects.filter(object => object.key.includes('/chunks/')).map(object => Number(object.key.split('/').pop()));
      const assembled = objects.filter(object => object.key.includes('/groups/')).map(object => Number(object.key.split('/').pop()));
      return json({ ...session, multipartId: undefined, received, assembled, complete: false });
    }
    if (request.method === 'PUT' && action === 'direct') {
      if (!direct) fail(400, '此任务使用分片上传');
      if (session.size > MAX_DIRECT_BYTES) fail(413, '直接上传的单个文件最大支持 100 MB');
      const length = request.headers.get('content-length');
      if (length === null) fail(411, '直接上传需要提供文件长度，请重新选择文件');
      if (Number(length) !== session.size) fail(400, '文件长度与上传任务不一致');
      if (!request.body && session.size > 0) fail(400, '未接收到文件内容');
      // Incoming request bodies carry a fixed length; stream to R2 without buffering the file.
      let object: R2Object | null;
      try {
        object = await bucket.put(dataKey(id), request.body ?? new Uint8Array(), { sha256: session.sha256, httpMetadata: { contentType: 'application/octet-stream' } });
      } catch (error) {
        await ensureActive(bucket, id, cleanup);
        if (/checksum|sha.?256/i.test(error instanceof Error ? error.message : String(error))) fail(422, '完整文件 SHA-256 不一致，请重新上传');
        throw error;
      }
      await ensureActive(bucket, id, cleanup);
      if (object?.size !== session.size) {
        await bucket.delete(dataKey(id));
        fail(422, '完整文件长度校验失败，请重新上传');
      }
      return json({ received: true, size: object.size });
    }
    if (request.method === 'PUT' && action?.startsWith('chunks/')) {
      if (direct) fail(400, '此任务使用直接上传');
      const index = Number(chunkIndex);
      const expectedSize = expectedChunkSize(session, index);
      const expectedHash = request.headers.get('x-chunk-sha256') ?? '';
      if (!HASH.test(expectedHash)) fail(400, '分片 SHA-256 校验码无效');
      const bytes = await readBody(request, CHUNK_BYTES);
      if (bytes.length !== expectedSize) fail(400, '分片长度与文件大小不一致');
      const actualHash = hexBytes(await crypto.subtle.digest('SHA-256', bytes));
      if (actualHash !== expectedHash) fail(422, '分片完整性校验失败，请重试');
      if (await bucket.head(groupKey(id, Math.floor(index / GROUP_CHUNKS) + 1))) return json({ received: index, sha256: actualHash });
      const key = chunkKey(id, index);
      const saved = await bucket.put(key, bytes, { sha256: actualHash, customMetadata: { sha256: actualHash }, onlyIf: { etagDoesNotMatch: '*' } });
      if (!saved) {
        const previous = await bucket.head(key);
        if (previous?.customMetadata?.sha256 !== actualHash || previous.size !== expectedSize) fail(409, '该序号已存在不同内容，请重新上传文件');
      }
      await ensureActive(bucket, id, cleanup);
      return json({ received: index, sha256: actualHash });
    }
    if (request.method === 'POST' && action === 'assemble') {
      if (direct) fail(400, '此任务使用直接上传');
      const { partNumber } = await readJson(request);
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > session.groupCount) fail(400, '合并序号无效');
      const existing = await bucket.head(groupKey(id, partNumber));
      if (existing) return json({ assembled: partNumber });
      const start = (partNumber - 1) * GROUP_CHUNKS;
      const end = Math.min(start + GROUP_CHUNKS, session.chunkCount);
      const length = Math.min(session.size - start * CHUNK_BYTES, GROUP_CHUNKS * CHUNK_BYTES);
      const combined = new Uint8Array(length);
      const keys: string[] = [];
      let offset = 0;
      for (let index = start; index < end; index++) {
        const key = chunkKey(id, index), chunk = await bucket.get(key);
        if (!chunk || chunk.size !== expectedChunkSize(session, index)) fail(409, `分片 ${index + 1} 尚未完整接收，请重试上传`);
        const bytes = new Uint8Array(await chunk.arrayBuffer());
        if (hexBytes(await crypto.subtle.digest('SHA-256', bytes)) !== chunk.customMetadata?.sha256) fail(422, `分片 ${index + 1} 校验失败`);
        combined.set(bytes, offset); offset += bytes.length; keys.push(key);
      }
      const upload = bucket.resumeMultipartUpload(dataKey(id), session.multipartId!);
      const part = await upload.uploadPart(partNumber, combined);
      await bucket.put(groupKey(id, partNumber), '', { customMetadata: { partNumber: String(part.partNumber), etag: part.etag } });
      await ensureActive(bucket, id, cleanup);
      await bucket.delete(keys);
      return json({ assembled: partNumber });
    }
    if (request.method === 'POST' && action === 'complete') {
      let object = await bucket.get(dataKey(id));
      if (!object) {
        if (session.size === 0) {
          await bucket.put(dataKey(id), new Uint8Array(), { sha256: session.sha256 });
        } else {
          if (direct) fail(409, '文件尚未完整接收，请继续上传');
          const groups = await allObjects(bucket, `staging/${id}/groups/`);
          const parts = groups.map(group => ({ partNumber: Number(group.customMetadata?.partNumber), etag: group.customMetadata?.etag ?? '' })).sort((a, b) => a.partNumber - b.partNumber);
          if (parts.length !== session.groupCount || parts.some((part, index) => part.partNumber !== index + 1 || !part.etag)) fail(409, '分片尚未全部合并，请重试');
          await bucket.resumeMultipartUpload(dataKey(id), session.multipartId!).complete(parts);
        }
        object = await bucket.get(dataKey(id));
      }
      if (!object || object.size !== session.size) fail(422, '完整文件长度校验失败，请重新上传');
      const actualHash = await hashStream(object.body);
      if (actualHash !== session.sha256) {
        await bucket.delete(dataKey(id));
        fail(422, '完整文件 SHA-256 不一致，请重新上传');
      }
      const { multipartId, ...metadata } = session;
      const record: FileRecord = { ...metadata, verifiedAt: new Date().toISOString() };
      await ensureActive(bucket, id, cleanup);
      await bucket.put(recordKey(id), JSON.stringify(record), { customMetadata: { record: JSON.stringify(record) } });
      await ensureActive(bucket, id, cleanup);
      await deleteStaging(bucket, id);
      return json({ complete: true, file: record });
    }
    return fail(405, '不支持此操作');
  } catch (error) {
    if (error instanceof TransferError) return json({ error: error.message }, error.status);
    console.error('Transfer operation failed', error instanceof Error ? error.message : 'unknown error');
    return json({ error: '文件服务暂时不可用，请稍后重试' }, 503);
  } finally {
    if (!context) await Promise.all(background);
  }
}
