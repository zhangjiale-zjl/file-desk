import { supportsImage } from '../shared/image-types.mjs';

const TEXT_FILE = /\.(txt|log|md|markdown|json|jsonl|ndjson|csv|tsv|ya?ml|xml|html?|css|[cm]?js|[cm]?ts|jsx|tsx|py|sh|bash|zsh|ps1|bat|cmd|ini|conf|cfg|toml|sql|c|h|cc|cpp|hpp|rs|go|java|rb|out|err)(?:\.\d+)?$/i;

/** @param {import('../shared/file-record').FileRecord} file @returns {'text' | 'image' | null} */
export function clipboardKind(file) {
  if (file.contentKind === 'image') return supportsImage(file.mime) ? 'image' : null;
  return file.contentKind === 'text' || TEXT_FILE.test(file.name) ? 'text' : null;
}

/** @param {Blob} blob @returns {Promise<Blob>} */
async function clipboardImage(blob) {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法复制图片，请下载原图');
    context.drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('无法复制图片，请下载原图')), 'image/png'));
  } finally { bitmap.close(); }
}

/** @param {'text' | 'image'} kind @param {() => Promise<Blob>} load @returns {Promise<void>} */
export async function copyContent(kind, load) {
  const clipboard = navigator.clipboard;
  if (!clipboard?.write || typeof ClipboardItem === 'undefined') {
    if (kind === 'text' && clipboard?.writeText) {
      const blob = await load();
      await clipboard.writeText(new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer()));
      return;
    }
    throw new Error('当前浏览器不支持直接复制，请下载内容后复制');
  }
  const mime = kind === 'text' ? 'text/plain' : 'image/png';
  const data = Promise.resolve().then(load).then(async blob => kind === 'text'
    ? new Blob([new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer())], { type: mime })
    : clipboardImage(blob));
  // Start the clipboard write in the click handler; verified data can arrive later.
  // Observe both promises even if permission is denied before loading finishes.
  try { await Promise.all([data, clipboard.write([new ClipboardItem({ [mime]: data })])]); }
  catch (error) { void data.catch(() => {}); throw error; }
}
