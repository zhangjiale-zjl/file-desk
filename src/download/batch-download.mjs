import { downloadVerified } from './parallel-download.mjs';
import { abortable } from '../shared/abortable.mjs';

/** @param {{name:string}[]} files */
export function archiveNames(files) {
  const used = new Set();
  return files.map(file => {
    let name = (file.name.replace(/\\/g, '/').split('/').pop() || '文件').normalize('NFC')
      .replace(/[<>:"|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/g, '').trim() || '文件';
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) name = '_' + name;
    const dot = name.lastIndexOf('.'), base = dot > 0 ? name.slice(0, dot) : name, extension = dot > 0 ? name.slice(dot) : '';
    let candidate = name, count = 2;
    while (used.has(candidate.toLocaleLowerCase('en-US'))) candidate = `${base} (${count++})${extension}`;
    used.add(candidate.toLocaleLowerCase('en-US')); return candidate;
  });
}

/** Conservative allowance for ZIP headers, UTF-8 filenames and the directory. */
export function archiveBytesEstimate(files) {
  return files.reduce((total, file) => total + file.size + new TextEncoder().encode(file.name).length * 2 + 512, 1024);
}

/**
 * Stream verified original files into one ZIP. The caller commits its output
 * only after this resolves; corruption, cancellation or disk failure rejects.
 * @param {{id:string,name:string,size:number,sha256:string,createdAt?:string}[]} files
 * @param {{write:(bytes:Uint8Array)=>Promise<unknown>,signal?:AbortSignal,fetcher?:typeof fetch,onProgress?:(value:{file:typeof files[number],completed:number,totalFiles:number,received:number,totalBytes:number,fileReceived:number,fileVerified:boolean})=>void}} options
 */
export async function downloadArchive(files, { write, signal, fetcher, onProgress }) {
  const targets = [...new Map(files.map(file => [file.id, file])).values()];
  if (!targets.length) throw new Error('请先选择要下载的内容');
  signal?.throwIfAborted();
  // The ZIP module resolves browser asset URLs when it loads.
  const { ZipWriter } = await import('@zip.js/zip.js/lib/zip-core-external.js');
  signal?.throwIfAborted();
  const controller = new AbortController(), activeSignal = controller.signal;
  const relay = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', relay, { once: true });
  const names = archiveNames(targets), totalBytes = targets.reduce((sum, file) => sum + file.size, 0);
  const zip = new ZipWriter(new WritableStream({ write: bytes => abortable(Promise.resolve().then(() => write(bytes)), activeSignal) }), { level: 0, useWebWorkers: false, bufferedWrite: false });
  let receivedBefore = 0;
  try {
    for (const [index, file] of targets.entries()) {
      activeSignal.throwIfAborted();
      let entryController;
      const stream = new TransformStream({ start(controller) { entryController = controller; } });
      const stopEntry = () => entryController.error(activeSignal.reason);
      activeSignal.addEventListener('abort', stopEntry, { once: true });
      const sink = stream.writable.getWriter();
      const report = (fileReceived, fileVerified = false) => onProgress?.({ file, completed: index + Number(fileVerified), totalFiles: targets.length, received: receivedBefore + fileReceived, totalBytes, fileReceived, fileVerified });
      report(0);
      const adding = zip.add(names[index], stream.readable, { signal: activeSignal, uncompressedSize: file.size, lastModDate: file.createdAt ? new Date(file.createdAt) : new Date() });
      const receiving = (async () => {
        try {
          await downloadVerified(file, { fetcher, signal: activeSignal, write: async bytes => {
            // Small input chunks bound the ZIP pipeline's intermediate queues.
            for (let offset = 0; offset < bytes.length; offset += 65_536) await sink.write(bytes.subarray(offset, offset + 65_536));
          }, onProgress: value => report(value) });
          await sink.close();
        } catch (error) { entryController.error(error); throw error; }
      })();
      try { await Promise.all([adding, receiving]); }
      catch (error) {
        controller.abort(error);
        await Promise.allSettled([adding, receiving]);
        if (signal?.aborted) throw signal.reason;
        throw new Error(`${file.name}：${error instanceof Error ? error.message : '下载失败，请重试'}`);
      } finally { activeSignal.removeEventListener('abort', stopEntry); sink.releaseLock(); }
      report(file.size, true); receivedBefore += file.size;
    }
    activeSignal.throwIfAborted();
    await zip.close();
    activeSignal.throwIfAborted();
    return { count: targets.length, bytes: totalBytes };
  } finally { signal?.removeEventListener('abort', relay); controller.abort(); }
}
