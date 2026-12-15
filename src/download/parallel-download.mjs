import { Sha256 } from '../shared/sha256.mjs';
import { abortable } from '../shared/abortable.mjs';

export const DOWNLOAD_BLOCK_BYTES = 4 * 1024 ** 2;
export const DOWNLOAD_CONCURRENCY = 4;

class DownloadError extends Error {
  constructor(message, retryable = false) { super(message); this.retryable = retryable; }
}
const pause = signal => abortable(new Promise(resolve => setTimeout(resolve, 300)), signal);
const canRetry = error => !(error instanceof DownloadError) || error.retryable;

/**
 * Receive a bounded window of ranges, then hash and write them in file order.
 * The caller commits its temporary file only after this function succeeds.
 * @param {{id:string, size:number, sha256:string}} file
 * @param {{write:(bytes:Uint8Array)=>Promise<unknown>, onProgress?:(received:number)=>void, signal?:AbortSignal, fetcher?:typeof fetch}} options
 */
export async function downloadVerified(file, { write, onProgress, signal, fetcher = fetch }) {
  const controller = new AbortController(), activeSignal = controller.signal;
  const relay = () => controller.abort(signal?.reason);
  signal?.throwIfAborted(); signal?.addEventListener('abort', relay, { once: true });
  const count = Math.max(1, Math.ceil(file.size / DOWNLOAD_BLOCK_BYTES));
  const observed = new Float64Array(count), pending = new Map();
  const hash = new Sha256(); let written = 0, reported = 0;
  const progress = (index, received) => {
    observed[index] = received;
    let total = 0; for (const value of observed) total += value;
    reported = Math.max(reported, Math.min(file.size, total));
    onProgress?.(reported);
  };
  const consume = async bytes => {
    activeSignal.throwIfAborted();
    hash.update(bytes);
    await abortable(Promise.resolve().then(() => write(bytes)), activeSignal);
    written += bytes.length;
  };
  const open = async headers => {
    const attempt = new AbortController();
    const abort = () => attempt.abort(activeSignal.reason);
    activeSignal.throwIfAborted(); activeSignal.addEventListener('abort', abort, { once: true });
    let timer;
    const touch = () => { clearTimeout(timer); timer = setTimeout(() => attempt.abort(new DOMException('下载连接长时间没有数据，请重试', 'TimeoutError')), 60_000); };
    const close = () => { clearTimeout(timer); activeSignal.removeEventListener('abort', abort); attempt.abort(); };
    touch();
    try {
      const response = await abortable(fetcher(`/api/files/${file.id}/download`, { headers, credentials: 'same-origin', cache: 'no-store', signal: attempt.signal }), attempt.signal);
      if (!response.ok) throw new DownloadError(`下载请求失败（${response.status}），请刷新登录状态后重试`, response.status >= 500 || [408, 429].includes(response.status));
      touch(); return { response, signal: attempt.signal, touch, close };
    } catch (error) { close(); throw error; }
  };
  const openFirst = async headers => {
    for (let attempt = 0; ; attempt++) {
      try { return await open(headers); }
      catch (error) { if (activeSignal.aborted || !canRetry(error) || attempt >= 2) throw error; await pause(activeSignal); }
    }
  };
  const metadata = response => {
    if (response.headers.get('x-file-sha256') !== file.sha256) throw new DownloadError('文件校验信息不一致，请刷新文件列表后重试');
    const etag = response.headers.get('etag');
    if (etag && etag !== `"${file.sha256}"`) throw new DownloadError('文件版本已变化，请刷新文件列表后重试');
  };
  const readRange = async (index, initial) => {
    const start = index * DOWNLOAD_BLOCK_BYTES, end = Math.min(file.size, start + DOWNLOAD_BLOCK_BYTES) - 1, length = end - start + 1;
    for (let attempt = 0; ; attempt++) {
      let lease;
      try {
        progress(index, 0);
        lease = initial ?? await open({ Range: `bytes=${start}-${end}`, 'If-Range': `"${file.sha256}"` }); initial = undefined;
        const response = lease.response; metadata(response);
        if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${start}-${end}/${file.size}`) throw new DownloadError('下载区间响应不一致，文件未保存，请重试');
        if (!response.body) throw new DownloadError('下载内容为空，请重试', true);
        const bytes = new Uint8Array(length), reader = response.body.getReader(); let received = 0;
        try {
          while (true) {
            const { value, done } = await abortable(reader.read(), lease.signal); if (done) break;
            lease.touch();
            if (received + value.length > length) throw new DownloadError('下载区间长度不一致，文件未保存');
            bytes.set(value, received); received += value.length; progress(index, received);
          }
        } finally { reader.releaseLock(); }
        if (received !== length) throw new DownloadError('下载区间不完整，请重试', true);
        return bytes;
      } catch (error) {
        if (activeSignal.aborted || !canRetry(error) || attempt >= 2) throw error;
        await pause(activeSignal);
      } finally { lease?.close(); }
    }
  };
  const schedule = (index, initial) => {
    const work = readRange(index, initial); pending.set(index, work);
    void work.catch(() => {});
  };
  let first;
  try {
    const parallel = file.size > DOWNLOAD_BLOCK_BYTES;
    first = await openFirst(parallel ? { Range: `bytes=0-${DOWNLOAD_BLOCK_BYTES - 1}`, 'If-Range': `"${file.sha256}"` } : {});
    metadata(first.response);
    if (parallel && first.response.status === 206) {
      schedule(0, first); first = undefined;
      for (let index = 1; index < Math.min(DOWNLOAD_CONCURRENCY, count); index++) schedule(index);
      for (let index = 0; index < count; index++) {
        const bytes = await pending.get(index); pending.delete(index);
        if (index + DOWNLOAD_CONCURRENCY < count) schedule(index + DOWNLOAD_CONCURRENCY);
        await consume(bytes);
      }
    } else {
      // Servers or gateways without Range support can still stream a full response.
      if (first.response.status !== 200) throw new DownloadError('下载响应状态不一致，请重试');
      const reader = first.response.body?.getReader();
      let buffer = new Uint8Array(Math.min(DOWNLOAD_BLOCK_BYTES, file.size)), used = 0, received = 0;
      try {
        if (reader) while (true) {
          const { value, done } = await abortable(reader.read(), first.signal); if (done) break;
          first.touch(); received += value.length;
          if (received > file.size) throw new DownloadError('下载文件长度不一致，文件未保存');
          progress(0, received);
          let offset = 0;
          while (offset < value.length) {
            const length = Math.min(buffer.length - used, value.length - offset);
            buffer.set(value.subarray(offset, offset + length), used); used += length; offset += length;
            if (used === buffer.length) { await consume(buffer); buffer = new Uint8Array(Math.min(DOWNLOAD_BLOCK_BYTES, file.size - written)); used = 0; }
          }
        }
        if (used) await consume(buffer.subarray(0, used));
      } finally { reader?.releaseLock(); }
    }
    activeSignal.throwIfAborted();
    if (written !== file.size || hash.hex() !== file.sha256) throw new DownloadError('下载完整性校验失败，文件未保存，请重新下载');
    onProgress?.(file.size);
  } finally {
    first?.close(); controller.abort(); signal?.removeEventListener('abort', relay);
    await Promise.allSettled(pending.values());
  }
}
