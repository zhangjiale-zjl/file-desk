'use client';

import { useEffect, useRef, useState } from 'react';
import { CheckCheck, ChevronDown, LoaderCircle, Pause, Play, RefreshCw, X } from 'lucide-react';
import { DeskFooter, DeskHeader, FileIcon, HistoryPanel, bytesLabel, type HistoryEntry } from './desk-ui';
import FilePanel, { type BatchDownload } from './file-panel';
import { Sha256, hexBytes } from '../shared/sha256.mjs';
import { fileKind, uploadMime, verifiedBlob } from '../clipboard/clipboard-files.mjs';
import { clipboardKind, copyContent } from '../clipboard/copy-content.mjs';
import { downloadVerified } from '../download/parallel-download.mjs';
import { archiveBytesEstimate, downloadArchive } from '../download/batch-download.mjs';
import { batchDelete } from './batch-delete.mjs';
import { abortable } from '../shared/abortable.mjs';
import { UploadRunner } from '../upload/upload-runner.mjs';
import type { FileRecord } from '../shared/file-record';
import SendComposer from '../upload/send-composer';
import CleanupStatus, { type Cleanup } from './cleanup-status';
import ContentPreview from './content-preview';
import DeleteConfirmDialog from './delete-confirm-dialog';

type Direction = FileRecord['direction'];
type ContentKind = NonNullable<FileRecord['contentKind']>;
type Job = { key: string; file: File; direction: Direction; contentKind: ContentKind; state: 'queued' | 'running' | 'paused' | 'cancelling' | 'cancelled' | 'error'; phase: string; progress: number; hash?: string; sessionId?: string; storageKey?: string; error?: string };
type PendingTransfer = FileRecord & { expired?: boolean };
type Session = FileRecord & { complete?: boolean; file?: FileRecord; received?: number[]; assembled?: number[]; directUploaded?: boolean };
type DiskWriter = { write(chunk: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> };
const NOTICE_MS = 4200;
const CHUNK_BYTES = 96_000;
const GROUP_CHUNKS = 64;
const MAX_BYTES = 2 * 1024 ** 3;
const MAX_DIRECT_BYTES = 100_000_000;
const DIRECTION_STORAGE_KEY = 'file-desk:direction:v1';
const directionName = (direction: Direction) => direction === 'to-external' ? '分片发送' : '直接发送';
const resumeKey = (job: Job, hash: string) => `file-desk:v1:${job.direction}:${job.file.size}:${job.file.name}:${hash}${job.contentKind === 'file' ? '' : `:${job.contentKind}`}${job.direction === 'to-internal' ? ':direct' : ''}`;
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(new DOMException('Paused', 'AbortError'));
  const stop = () => { clearTimeout(timer); reject(new DOMException('Paused', 'AbortError')); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});
class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }
async function api(path: string, init: RequestInit = {}, signal?: AbortSignal, timeout = 45_000): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const attemptAbort = new AbortController();
    const relayAbort = () => attemptAbort.abort(signal?.reason);
    signal?.addEventListener('abort', relayAbort, { once: true });
    const timer = setTimeout(() => attemptAbort.abort(new DOMException('Request timed out', 'TimeoutError')), timeout);
    try {
      const response = await abortable(fetch(path, { ...init, signal: attemptAbort.signal, credentials: 'same-origin', cache: 'no-store' }), attemptAbort.signal) as Response;
      if (!response.headers.get('content-type')?.includes('application/json')) throw new ApiError(response.status === 200 ? 401 : response.status, '登录状态已过期或网络返回异常，请刷新页面重新登录');
      const data = await abortable(response.json(), attemptAbort.signal) as { error?: string };
      signal?.throwIfAborted();
      if (!response.ok) throw new ApiError(response.status, data.error || `请求失败（${response.status}）`);
      return data;
    } catch (error) {
      if (signal?.aborted) throw error;
      const retryable = !(error instanceof ApiError) || error.status >= 500 || error.status === 429 || error.status === 408;
      if (!retryable || attempt >= 4) {
        if (error instanceof DOMException && error.name === 'TimeoutError') throw new ApiError(408, '网络响应超时，请重试或取消上传');
        throw error;
      }
      await sleep(1000 * 2 ** attempt, signal);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', relayAbort); }
  }
}
const post = (path: string, data: unknown, signal?: AbortSignal) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }, signal);
async function fileHash(file: File, progress: (value: number) => void, signal: AbortSignal) {
  const hash = new Sha256();
  for (let offset = 0; offset < file.size; offset += 2_000_000) {
    signal.throwIfAborted();
    hash.update(new Uint8Array(await file.slice(offset, offset + 2_000_000).arrayBuffer()));
    progress(Math.min(100, Math.round((offset + 2_000_000) / file.size * 100)));
    await sleep(0, signal);
  }
  return hash.hex();
}

export default function TransferDesk() {
  const [direction, setDirection] = useState<Direction>('to-external');
  const [files, setFiles] = useState<FileRecord[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [downloads, setDownloads] = useState<Record<string, string>>({});
  const [batchDownload, setBatchDownload] = useState<BatchDownload | null>(null);
  const [copying, setCopying] = useState<Record<string, boolean>>({});
  const [deleting, setDeleting] = useState(new Set<string>());
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(true);
  const record = (entry: Pick<HistoryEntry, 'name' | 'size'>, action: HistoryEntry['action']) => {
    const item = { name: entry.name, size: entry.size, action, time: new Date().toISOString() };
    setHistory(current => [item, ...current]);
  };
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  const [deleteTargets, setDeleteTargets] = useState<FileRecord[] | null>(null);
  const [previewFile, setPreviewFile] = useState<FileRecord | null>(null);
  const [pendingTransfers, setPendingTransfers] = useState<PendingTransfer[]>([]);
  const [pendingCleanup, setPendingCleanup] = useState<Record<string, string>>({});
  const [cleanups, setCleanups] = useState<Cleanup[]>([]);
  const refreshing = useRef(false);
  const listRevision = useRef(0);
  const queue = useRef<Job[]>([]);
  const runner = useRef<UploadRunner<Job> | null>(null);
  const removedTransfers = useRef(new Set<string>());
  const removedFiles = useRef(new Set<string>());
  const copyControllers = useRef(new Map<string, AbortController>());
  const downloadControllers = useRef(new Map<string, AbortController>());
  const batchController = useRef<AbortController | null>(null);
  const batchFileIds = useRef(new Set<string>());
  const selectDirection = (value: Direction) => {
    setDirection(value);
    try { localStorage.setItem(DIRECTION_STORAGE_KEY, value); } catch {}
  };
  const refresh = async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    const revision = listRevision.current;
    try {
      const data = await api('/api/files');
      setCleanups(data.cleanups ?? []);
      const available: FileRecord[] = data.files.filter((file: FileRecord) => !removedFiles.current.has(file.id));
      if (revision === listRevision.current) {
        setFiles(available);
        setLastUpdated(Date.now());
      }
      const pending: PendingTransfer[] = [];
      let cursor: string | null = null;
      do {
        const page = await api(`/api/transfers${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
        pending.push(...page.transfers); cursor = page.cursor;
      } while (cursor);
      setPendingTransfers(pending.filter(item => !removedTransfers.current.has(item.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      setFailure('');
    }
    catch (error) { setFailure(error instanceof Error ? error.message : '无法读取文件列表，请重试'); }
    finally { refreshing.current = false; setLoading(false); }
  };
  useEffect(() => {
    try {
      const saved = localStorage.getItem(DIRECTION_STORAGE_KEY);
      if (saved === 'to-external' || saved === 'to-internal') setDirection(saved);
    } catch {}
  }, []);
  useEffect(() => { void refresh(); const timer = setInterval(() => void refresh(), 5_000); return () => clearInterval(timer); }, []);
  useEffect(() => () => runner.current?.stop(), []);
  useEffect(() => () => { for (const controller of copyControllers.current.values()) controller.abort(); }, []);
  useEffect(() => () => { for (const controller of downloadControllers.current.values()) controller.abort(); }, []);
  const patch = (key: string, updates: Partial<Job>) => {
    queue.current = queue.current.map(job => job.key === key ? { ...job, ...updates } : job);
    setJobs([...queue.current]);
  };
  const upload = async (job: Job, signal: AbortSignal) => {
    signal.throwIfAborted();
    const update = (updates: Partial<Job>) => { if (!signal.aborted) patch(job.key, updates); };
    update({ state: 'running', phase: '正在计算文件校验码', progress: 0, error: undefined });
    const hash = job.hash ?? await fileHash(job.file, value => update({ progress: value }), signal);
    signal.throwIfAborted();
    const storageKey = resumeKey(job, hash);
    update({ hash, storageKey, progress: 0, phase: '正在连接文件站' });
    const remembered = (() => { try { return localStorage.getItem(storageKey); } catch { return null; } })();
    let createId = remembered ?? undefined;
    let session: Session | undefined;
    if (remembered) {
      update({ sessionId: remembered });
      try { session = await api(`/api/transfers/${remembered}`, {}, signal); }
      catch (error) {
        if (!(error instanceof ApiError) || ![404, 410].includes(error.status)) throw error;
        if (error.status === 410) createId = undefined;
      }
    }
    if (!session) {
      const id = createId ?? crypto.randomUUID();
      signal.throwIfAborted();
      update({ sessionId: id });
      try { localStorage.setItem(storageKey, id); } catch {}
      session = await post('/api/transfers', { id, name: job.file.name, size: job.file.size, sha256: hash, direction: job.direction, contentKind: job.contentKind, mime: uploadMime(job.file, job.contentKind) }, signal);
    }
    if (!session) throw new Error('无法创建上传任务，请重试');
    if (session.complete && (session.file?.sha256 !== hash || session.file?.size !== job.file.size || session.file?.direction !== job.direction || (session.file?.contentKind ?? 'file') !== job.contentKind)) throw new ApiError(409, '已保存任务与当前文件不一致，请重试');
    let confirmed: FileRecord | undefined = session.file;
    if (!session.complete) {
      if (session.uploadMode === 'direct') {
        if (!session.directUploaded && job.file.size > 0) {
          update({ phase: `正在直接上传 ${bytesLabel(job.file.size)}`, progress: 0 });
          await api(`/api/transfers/${session.id}/direct`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: job.file }, signal, 300_000);
        }
      } else {
        const received = new Set(session.received ?? []);
        const assembled = new Set(session.assembled ?? []);
        let uploaded = 0;
        for (let index = 0; index < session.chunkCount; index++) if (received.has(index) || assembled.has(Math.floor(index / GROUP_CHUNKS) + 1)) uploaded += Math.min(CHUNK_BYTES, job.file.size - index * CHUNK_BYTES);
        for (let part = 1; part <= session.groupCount; part++) {
          signal.throwIfAborted();
          if (assembled.has(part)) continue;
          const indices: number[] = [];
          for (let index = (part - 1) * GROUP_CHUNKS; index < Math.min(part * GROUP_CHUNKS, session.chunkCount); index++) if (!received.has(index)) indices.push(index);
          let next = 0;
          const send = async () => {
            while (next < indices.length) {
              signal.throwIfAborted();
              const index = indices[next++];
              const bytes = new Uint8Array(await job.file.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).arrayBuffer());
              const chunkHash = hexBytes(await crypto.subtle.digest('SHA-256', bytes));
              await api(`/api/transfers/${session!.id}/chunks/${index}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': chunkHash }, body: bytes }, signal);
              uploaded += bytes.length;
              update({ progress: Math.round(uploaded / Math.max(1, job.file.size) * 94), phase: `已上传 ${bytesLabel(uploaded)} / ${bytesLabel(job.file.size)}` });
            }
          };
          await Promise.all(Array.from({ length: Math.min(3, indices.length) }, send));
          update({ phase: '正在合并已接收的分片' });
          await post(`/api/transfers/${session.id}/assemble`, { partNumber: part }, signal);
        }
      }
      update({ progress: 97, phase: '正在核对完整文件 SHA-256' });
      const result = await post(`/api/transfers/${session.id}/complete`, {}, signal);
      if (!result.complete || result.file.sha256 !== hash || result.file.size !== job.file.size) throw new Error('完整文件校验结果不一致，请重新上传');
      confirmed = result.file;
    }
    signal.throwIfAborted();
    if (!confirmed) throw new Error('未收到文件确认，请刷新列表');
    const savedFile = confirmed;
    listRevision.current++;
    setFiles(current => [savedFile, ...current.filter(file => file.id !== savedFile.id)]);
    setLastUpdated(Date.now());
    record(savedFile, '已发送');
    removedTransfers.current.add(session.id);
    setPendingTransfers(current => current.filter(transfer => transfer.id !== session.id));
    queue.current = queue.current.filter(entry => entry.key !== job.key);
    setJobs([...queue.current]);
    setNotice(`${job.file.name} 已上传并校验`);
  };
  const runQueue = () => {
    if (!runner.current) runner.current = new UploadRunner<Job>({
      next: () => queue.current.find(item => item.state === 'queued'),
      key: job => job.key,
      run: upload,
      onError: (job, error, signal) => {
          const latest = queue.current.find(item => item.key === job.key);
          if (!latest || ['paused', 'queued', 'cancelling', 'cancelled'].includes(latest.state) || signal.aborted) return;
          if (error instanceof ApiError && [409, 410, 422].includes(error.status) && latest?.hash) {
            try { localStorage.removeItem(resumeKey(job, latest.hash)); } catch {}
          }
          patch(job.key, { state: 'error', phase: '上传未完成', error: error instanceof Error ? error.message : '上传失败，请重试' });
      },
    });
    void runner.current.kick();
  };
  const addEntries = (incoming: { file: File; contentKind?: ContentKind }[]) => {
    const maximum = direction === 'to-internal' ? MAX_DIRECT_BYTES : MAX_BYTES;
    if (incoming.some(entry => entry.file.size > maximum)) setFailure(direction === 'to-internal' ? '直接发送的单个文件最大支持 100 MB' : '分片发送的单个文件最大支持 2 GiB');
    const accepted = incoming.filter(entry => entry.file.size <= maximum).map(entry => ({ key: crypto.randomUUID(), file: entry.file, contentKind: entry.contentKind ?? fileKind(entry.file) as ContentKind, direction, state: 'queued' as const, phase: '等待上传', progress: 0 }));
    queue.current.push(...accepted); setJobs([...queue.current]);
    if (accepted.length) { setExpanded(true); void runQueue(); }
  };
  const addFiles = (selected: FileList | File[]) => addEntries(Array.from(selected).map(file => ({ file })));
  const toggleJob = (job: Job) => {
    if (job.state === 'running' || job.state === 'queued') {
      patch(job.key, { state: 'paused', phase: '已暂停，点击继续上传' });
      runner.current?.abort(job.key);
    } else { patch(job.key, { state: 'queued', phase: '等待继续上传', error: undefined }); void runQueue(); }
  };
  const forgetSession = (id: string) => {
    try {
      for (let index = localStorage.length - 1; index >= 0; index--) {
        const key = localStorage.key(index);
        if (key?.startsWith('file-desk:v1:') && localStorage.getItem(key) === id) localStorage.removeItem(key);
      }
    } catch {}
  };
  const cancelJob = async (selected: Job) => {
    const job = queue.current.find(item => item.key === selected.key);
    if (!job || job.state === 'cancelling') return;
    patch(job.key, { state: 'cancelling', phase: '上传已停止，正在提交清理', error: undefined });
    runner.current?.abort(job.key);
    if (job.sessionId) forgetSession(job.sessionId);
    else if (job.hash) { try { localStorage.removeItem(resumeKey(job, job.hash)); } catch {} }
    runQueue();
    try {
      if (job.sessionId) {
        const removed = await api(`/api/transfers/${job.sessionId}`, { method: 'DELETE' });
        if (removed.cleanup) rememberCleanup(removed.cleanup);
        removedTransfers.current.add(job.sessionId);
        setPendingTransfers(current => current.filter(item => item.id !== job.sessionId));
      }
      queue.current = queue.current.filter(item => item.key !== job.key); setJobs([...queue.current]);
      setNotice(`已取消：${job.file.name}`); void refresh();
    } catch (error) {
      patch(job.key, { state: 'cancelled', phase: '取消请求未确认，请重试', error: error instanceof Error ? error.message : '请点击重试取消' });
    }
  };
  const cancelPending = async (transfer: PendingTransfer) => {
    setPendingCleanup(current => ({ ...current, [transfer.id]: 'loading' }));
    forgetSession(transfer.id);
    try {
      const removed = await api(`/api/transfers/${transfer.id}`, { method: 'DELETE' });
      if (removed.cleanup) rememberCleanup(removed.cleanup);
      removedTransfers.current.add(transfer.id);
      setPendingTransfers(current => current.filter(item => item.id !== transfer.id));
      setNotice(`已取消：${transfer.name}`);
    } catch (error) { setPendingCleanup(current => ({ ...current, [transfer.id]: error instanceof Error ? error.message : '清理失败，请重试' })); }
    finally { setPendingCleanup(current => { if (current[transfer.id] !== 'loading') return current; const next = { ...current }; delete next[transfer.id]; return next; }); }
  };
  const rememberCleanup = (item: Cleanup) => setCleanups(current => [...(item.localState === 'done' && item.remoteState === 'done' ? [] : [item]), ...current.filter(value => value.id !== item.id)]);
  const download = async (file: FileRecord) => {
    if (downloadControllers.current.has(file.id)) return;
    const controller = new AbortController(); downloadControllers.current.set(file.id, controller);
    setDownloads(state => ({ ...state, [file.id]: '准备下载' })); setFailure('');
    let writer: DiskWriter | undefined;
    let completed = false;
    try {
      const picker = (window as unknown as { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<DiskWriter> }> }).showSaveFilePicker;
      if (picker) {
        try { const handle = await picker.call(window, { suggestedName: file.name }); writer = await handle.createWritable(); }
        catch (error) { if (error instanceof DOMException && error.name === 'AbortError') throw error; }
      }
      if (!writer && file.size > 128 * 1024 ** 2) throw new Error('当前浏览器不支持大文件直接保存，请用 Chrome 或 Edge 打开本站后下载');
      const buffers: Uint8Array[] = [];
      const started = performance.now(); let updated = 0;
      await downloadVerified(file, {
        signal: controller.signal,
        write: async bytes => { if (writer) await writer.write(bytes); else buffers.push(bytes); },
        onProgress: received => {
          const now = performance.now();
          if (now - updated < 200 && received !== file.size) return;
          updated = now;
          const speed = received / Math.max(0.001, (now - started) / 1000);
          setDownloads(state => ({ ...state, [file.id]: received === file.size ? '正在校验' : `${Math.floor(received / Math.max(1, file.size) * 100)}% · ${bytesLabel(speed)}/s` }));
        },
      });
      if (writer) await writer.close();
      else {
        const url = URL.createObjectURL(new Blob(buffers as BlobPart[], { type: 'application/octet-stream' }));
        const anchor = document.createElement('a'); anchor.href = url; anchor.download = file.name;
        document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      record(file, '已下载');
      completed = true; setNotice(`${file.name} 下载完成，SHA-256 校验通过`);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setFailure(error instanceof Error ? error.message : '下载失败，请重试');
    } finally {
      controller.abort(); downloadControllers.current.delete(file.id);
      if (writer && !completed) await writer.abort().catch(() => {});
      setDownloads(state => { const next = { ...state }; delete next[file.id]; return next; });
    }
  };
  const copyFile = async (file: FileRecord) => {
    const kind = clipboardKind(file);
    if (!kind || copyControllers.current.has(file.id)) return;
    const controller = new AbortController();
    copyControllers.current.set(file.id, controller);
    setCopying(current => ({ ...current, [file.id]: true })); setFailure('');
    try {
      await copyContent(kind, () => verifiedBlob(file, controller.signal));
      if (!controller.signal.aborted) setNotice(kind === 'text' ? '文字已复制' : '图片已复制');
    } catch (error) {
      if (!controller.signal.aborted) setFailure(error instanceof DOMException && error.name === 'NotAllowedError'
        ? '浏览器未允许复制，请保持页面在前台并允许剪贴板访问后重试'
        : error instanceof Error ? error.message : '复制失败，请重试');
    } finally {
      controller.abort(); copyControllers.current.delete(file.id);
      setCopying(current => { const next = { ...current }; delete next[file.id]; return next; });
    }
  };
  const downloadSelected = async (targets: FileRecord[]) => {
    if (batchController.current || !targets.length || targets.some(file => downloadControllers.current.has(file.id) || deleting.has(file.id))) return;
    const controller = new AbortController(); batchController.current = controller;
    const ids = new Set(targets.map(file => file.id)); batchFileIds.current = ids;
    for (const file of targets) downloadControllers.current.set(file.id, controller);
    setDownloads(current => ({ ...current, ...Object.fromEntries(targets.map(file => [file.id, '等待打包'])) }));
    const size = targets.reduce((sum, file) => sum + file.size, 0);
    setBatchDownload({ completed: 0, count: targets.length, received: 0, size, phase: '准备保存 ZIP' }); setFailure(''); setNotice('');
    let writer: DiskWriter | undefined, completed = false;
    try {
      const name = `批量下载-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`;
      const picker = (window as unknown as { showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<DiskWriter> }> }).showSaveFilePicker;
      if (picker) {
        try { const handle = await abortable(picker.call(window, { suggestedName: name }), controller.signal) as { createWritable(): Promise<DiskWriter> }; writer = await handle.createWritable(); }
        catch (error) { if (error instanceof DOMException && error.name === 'AbortError') throw error; }
      }
      controller.signal.throwIfAborted();
      const memoryLimit = 128 * 1024 ** 2;
      if (!writer && archiveBytesEstimate(targets) > memoryLimit) throw new Error('当前浏览器批量下载最多支持 128 MiB，请减少选择，或使用 Chrome / Edge 保存大文件 ZIP');
      const buffers: Uint8Array[] = []; let buffered = 0, updated = 0;
      await downloadArchive(targets, {
        signal: controller.signal,
        write: async bytes => {
          if (writer) await writer.write(bytes);
          else { buffered += bytes.length; if (buffered > memoryLimit) throw new Error('ZIP 超过当前浏览器 128 MiB 的保存上限，请减少选择'); buffers.push(bytes); }
        },
        onProgress: ({ file, completed, received, fileReceived, fileVerified }) => {
          const now = performance.now();
          if (!fileVerified && fileReceived > 0 && now - updated < 150 && fileReceived !== file.size) return;
          updated = now;
          setDownloads(current => ({ ...current, [file.id]: fileVerified ? '已校验，等待保存' : fileReceived === file.size ? '正在校验' : `${Math.floor(fileReceived / Math.max(1, file.size) * 100)}% · 打包中` }));
          setBatchDownload({ completed, count: targets.length, received, size, phase: fileVerified ? `${file.name} 已校验` : `正在下载：${file.name}` });
        },
      });
      setBatchDownload({ completed: targets.length, count: targets.length, received: size, size, phase: '正在保存 ZIP' });
      controller.signal.throwIfAborted();
      if (writer) await writer.close();
      else {
        const url = URL.createObjectURL(new Blob(buffers as BlobPart[], { type: 'application/zip' }));
        const anchor = document.createElement('a'); anchor.href = url; anchor.download = name;
        document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      record({ name, size }, '打包下载');
      completed = true; setNotice(`已下载 ${targets.length} 项内容为 ZIP，所有文件 SHA-256 校验通过`);
    } catch (error) {
      if (controller.signal.aborted || error instanceof DOMException && error.name === 'AbortError') setNotice('批量下载已取消');
      else setFailure(error instanceof Error ? error.message : '批量下载失败，请重试');
    } finally {
      controller.abort();
      if (writer && !completed) await writer.abort().catch(() => {});
      for (const id of ids) downloadControllers.current.delete(id);
      batchFileIds.current = new Set(); batchController.current = null; setBatchDownload(null);
      setDownloads(current => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.has(id))));
    }
  };
  const removeFiles = async (targets: FileRecord[], onProgress: (completed: number, total: number) => void) => {
    setDeleting(new Set(targets.map(file => file.id))); setFailure('');
    try {
      const result = await batchDelete(targets, async file => { const removed = await api(`/api/files/${file.id}`, { method: 'DELETE' }); if (removed.cleanup) rememberCleanup(removed.cleanup); return removed; }, onProgress);
      for (const file of result.deleted) { removedFiles.current.add(file.id); forgetSession(file.id); }
      setFiles(current => current.filter(file => !removedFiles.current.has(file.id)));
      if (result.deleted.length) setNotice(`已移除 ${result.deleted.length} 项内容，服务端正在后台清理`);
      return result;
    } finally { setDeleting(new Set()); }
  };
  const pending = pendingTransfers.filter(transfer => !jobs.some(job => job.sessionId === transfer.id));
  const queueCount = jobs.length + pending.length;
  return <>
    <DeskHeader history={historyOpen} setHistory={setHistoryOpen} />
    <main className="frame">
      {historyOpen && <HistoryPanel records={history} onBack={() => setHistoryOpen(false)} onClear={() => setHistory([])} />}
      <div className="workspace" hidden={historyOpen}>
        <div className="leftcol">
          <section className="panel sendpanel" aria-labelledby="upload-title">
            <div className="sendhead">
              <h2 className="paneltitle" id="upload-title">发送内容</h2>
              <div className="segment" role="group" aria-label="上传方式">
                {(['to-external', 'to-internal'] as const).map(value => <button key={value}
                  aria-pressed={direction === value} onClick={() => selectDirection(value)}>{directionName(value)}</button>)}
              </div>
            </div>
            <SendComposer direct={direction === 'to-internal'} onSend={addEntries} onFiles={addFiles} onError={setFailure} />
          </section>
          <section className="panel queue" aria-labelledby="queue-title">
            <div className="queuehead">
              <h2 className="paneltitle" id="queue-title">传输队列 <span className="pill">{queueCount}</span></h2>
              {queueCount > 0 && <button className="mutebtn" aria-expanded={expanded} aria-controls="tasks"
                onClick={() => setExpanded(!expanded)}>
                {expanded ? '收起' : '展开'}<ChevronDown size={16} />
              </button>}
            </div>
            {!queueCount && <p className="queueempty"><CheckCheck size={17} />暂无进行中的任务</p>}
            <div id="tasks" className="queueitems" hidden={!expanded}>
              {jobs.map(job => {
                const running = job.state === 'running' || job.state === 'queued';
                const toggleLabel = running ? '暂停上传' : job.state === 'error' ? '重试上传' : '继续上传';
                return <article className="job" key={job.key}>
                  <div className="jobmain">
                    <FileIcon name={job.file.name} image={job.contentKind === 'image'} />
                    <div className="jobtext"><b title={job.file.name}>{job.file.name}</b>
                      <small>{bytesLabel(job.file.size)} · {directionName(job.direction)}</small>
                    </div>
                    <div className="jobbuttons">
                      {job.state === 'cancelling' ? <LoaderCircle className="spin" size={16} aria-label="正在清理上传" />
                        : job.state === 'cancelled' ? <button className="mutebtn" onClick={() => void cancelJob(job)}>
                          <RefreshCw size={14} />重试取消
                        </button> : <>
                          <button className="iconbtn go" aria-label={toggleLabel} title={toggleLabel} onClick={() => toggleJob(job)}>
                            {running ? <Pause size={16} /> : <Play size={16} />}
                          </button>
                          <button className="iconbtn" aria-label={`取消上传 ${job.file.name}`} title="取消上传" onClick={() => void cancelJob(job)}>
                            <X size={17} />
                          </button>
                        </>}
                    </div>
                  </div>
                  <div className="bar" role="progressbar" aria-label={job.file.name} aria-valuenow={job.progress}>
                    <i style={{ width: job.progress + '%' }} />
                  </div>
                  <div className="jobfoot"><span>{job.phase}</span><strong>{job.progress}%</strong></div>
                  {job.error && <p className="inline-error" role="alert">{job.error}</p>}
                </article>;
              })}
              {pending.length > 0 && <div className="pending-uploads">
                <p className="pending-help">重新选择同一文件可继续未完成的上传。</p>
                {pending.map(transfer => <div className="pending-upload" key={transfer.id}>
                  <div>
                    <span className="pending-name" title={transfer.name}>{transfer.name}</span>
                    <small>{bytesLabel(transfer.size)} · {directionName(transfer.direction)}{transfer.expired ? ' · 已过期' : ''}</small>
                    {pendingCleanup[transfer.id] && pendingCleanup[transfer.id] !== 'loading' &&
                      <p className="inline-error">{pendingCleanup[transfer.id]}</p>}
                  </div>
                  <button className="cancel-pending" disabled={pendingCleanup[transfer.id] === 'loading'}
                    aria-label={`取消未完成上传 ${transfer.name}`} onClick={() => void cancelPending(transfer)}>
                    {pendingCleanup[transfer.id] === 'loading' ? <LoaderCircle size={15} className="spin" /> : <X size={15} />}取消
                  </button>
                </div>)}
              </div>}
            </div>
          </section>
          <CleanupStatus items={cleanups} onRetry={async id => rememberCleanup(await post(`/api/cleanups/${id}/retry`, {}))} />
        </div>
        <FilePanel files={files} loading={loading} lastUpdated={lastUpdated} downloads={downloads} batch={batchDownload}
          copying={copying} deleting={deleting} inBatch={id => batchFileIds.current.has(id)}
          refresh={refresh} onCopy={copyFile} onDownload={download} onCancelDownload={id => downloadControllers.current.get(id)?.abort()}
          onBatchDownload={downloadSelected} onCancelBatch={() => batchController.current?.abort()} onDelete={setDeleteTargets}
          onPreview={setPreviewFile} onNotice={setNotice} />
      </div>
      <DeskFooter />
    </main>
    {(failure || notice) && <div role={failure ? 'alert' : 'status'} className={failure ? 'toast error' : 'toast'}>
      <span>{failure || notice}</span>
      <button aria-label="关闭提示" onClick={() => { setFailure(''); setNotice(''); }}><X size={17} /></button>
    </div>}
    <ContentPreview file={previewFile} onClose={() => setPreviewFile(null)} onNotice={setNotice} onDownload={download} />
    <DeleteConfirmDialog files={deleteTargets} onClose={() => setDeleteTargets(null)} onConfirm={removeFiles} />
  </>;
}
