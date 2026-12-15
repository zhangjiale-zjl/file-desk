import { Sha256 } from '../shared/sha256.mjs';
import { IMAGE_TYPES, supportsImage } from '../shared/image-types.mjs';

export const fileKind = file => supportsImage(file.type) ? 'image' : 'file';
export const uploadMime = (file, kind) => kind === 'text' ? 'text/plain;charset=utf-8' : kind === 'image' && supportsImage(file.type) ? file.type : 'application/octet-stream';
function clipboardName(prefix, extension) {
  const time = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date()).replace(/\D/g, '');
  return `${prefix}-${time}-${crypto.randomUUID().slice(0, 6)}.${extension}`;
}
export function textNote(text) {
  return new File([text], clipboardName('粘贴文字', 'txt'), { type: 'text/plain;charset=utf-8' });
}
export function imageNote(file) {
  if (!supportsImage(file.type)) throw new Error('支持粘贴 PNG、JPEG、WebP、GIF、BMP 和 AVIF 图片');
  return new File([file], clipboardName('粘贴图片', IMAGE_TYPES[file.type]), { type: file.type });
}
export function namedNote(file, name) {
  const suffix = file.name.match(/\.[^.]+$/)?.[0] ?? '';
  const clean = name.trim().replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-').replace(/[. ]+$/g, '');
  if (!clean) return file;
  const base = suffix && clean.toLowerCase().endsWith(suffix.toLowerCase()) ? clean.slice(0, -suffix.length) : clean;
  if (!base) return file;
  const filename = `${base}${suffix}`;
  return filename === file.name ? file : new File([file], filename, { type: file.type, lastModified: file.lastModified });
}
export function pastedImageFiles(data) {
  const files = Array.from(data.items ?? []).filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
  return (files.length ? files : Array.from(data.files ?? [])).filter(file => file.type.startsWith('image/'));
}
export function insertPastedText(current, start, end, pasted) {
  return { text: current.slice(0, start) + pasted + current.slice(end), caret: start + pasted.length };
}
export async function verifiedBlob(file, signal) {
  if (file.size > 32 * 1024 ** 2) throw new Error('超过 32 MiB 的内容请下载后查看');
  const response = await fetch(`/api/files/${file.id}/download`, { cache: 'no-store', credentials: 'same-origin', signal });
  if (!response.ok || response.headers.get('x-file-sha256') !== file.sha256) throw new Error('内容读取失败，请刷新登录状态后重试');
  const hash = new Sha256(), buffers = [];
  let length = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        length += value.length;
        if (length > file.size) { await reader.cancel(); throw new Error('内容长度校验失败，请重新读取'); }
        hash.update(value); buffers.push(value);
      }
    } finally { reader.releaseLock(); }
  }
  if (length !== file.size || hash.hex() !== file.sha256) throw new Error('内容完整性校验失败，请重新读取');
  return new Blob(buffers, { type: file.mime });
}
