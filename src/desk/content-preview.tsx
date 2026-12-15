'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, CheckCheck, Copy, LoaderCircle, X } from 'lucide-react';
import { verifiedBlob } from '../clipboard/clipboard-files.mjs';
import { copyContent } from '../clipboard/copy-content.mjs';
import type { FileRecord } from '../shared/file-record';

type Content = { loading: boolean; error?: string; blob?: Blob; text?: string; imageUrl?: string };
export default function ContentPreview({ file, onClose, onNotice, onDownload }: { file: FileRecord | null; onClose(): void; onNotice(message: string): void; onDownload(file: FileRecord): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const textArea = useRef<HTMLTextAreaElement>(null);
  const [content, setContent] = useState<Content>({ loading: true });
  const [copyMessage, setCopyMessage] = useState('');
  useEffect(() => {
    if (!file) return;
    const element = dialog.current, abort = new AbortController();
    let imageUrl: string | undefined;
    setContent({ loading: true }); setCopyMessage('');
    if (element && !element.open) element.showModal();
    void (async () => {
      try {
        const blob = await verifiedBlob(file, abort.signal);
        if (abort.signal.aborted) return;
        if (file.contentKind === 'text') {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
          if (!abort.signal.aborted) setContent({ loading: false, blob, text });
        } else {
          imageUrl = URL.createObjectURL(blob);
          setContent({ loading: false, blob, imageUrl });
        }
      } catch (error) {
        if (!abort.signal.aborted) setContent({ loading: false, error: error instanceof Error ? error.message : '内容读取失败，请重试' });
      }
    })();
    return () => { abort.abort(); if (imageUrl) URL.revokeObjectURL(imageUrl); element?.close(); };
  }, [file]);
  const copy = async () => {
    try {
      const blob = content.blob;
      if (!blob) return;
      await copyContent(file?.contentKind === 'text' ? 'text' : 'image', () => Promise.resolve(blob));
      setCopyMessage('已复制到剪贴板'); onNotice(file?.contentKind === 'text' ? '文字已复制' : '图片已复制');
    } catch (error) {
      if (content.text !== undefined) { textArea.current?.focus(); textArea.current?.select(); setCopyMessage('文字已选中，请按 Ctrl+C 复制'); }
      else setCopyMessage(error instanceof Error ? error.message : '请在图片上右键复制，或下载原图');
    }
  };
  if (!file) return null;
  return <dialog ref={dialog} className="content-dialog" aria-labelledby="content-title" onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="content-dialog-inner"><div className="content-dialog-heading"><div><p>{file.contentKind === 'text' ? '收到的文字' : '收到的图片'}</p><h2 id="content-title">{file.name}</h2></div><button aria-label="关闭内容窗口" onClick={onClose}><X size={20} /></button></div>
      <div className="content-dialog-body">{content.loading ? <div className="content-loading"><LoaderCircle size={24} className="spin" /><p>正在读取并校验完整性…</p></div> : content.error ? <p className="content-error" role="alert">{content.error}</p> : content.text !== undefined ? <textarea ref={textArea} aria-label="收到的文字内容" value={content.text} readOnly spellCheck={false} /> : content.imageUrl ? <img className="received-image" src={content.imageUrl} alt={file.name} onError={() => setContent(current => ({ ...current, error: '图片无法显示，请下载原图查看' }))} /> : null}</div>
      <div className="content-dialog-footer"><div className="content-copy-status" role="status">{copyMessage || (!content.loading && !content.error ? <><CheckCheck size={14} />SHA-256 完整性校验通过</> : '')}</div><div className="content-dialog-actions"><button className="download-button" onClick={() => onDownload(file)}><ArrowDownToLine size={15} />下载{file.contentKind === 'image' ? '原图' : '文字'}</button><button className="primary-button" disabled={content.loading || !!content.error} onClick={() => void copy()}><Copy size={15} />复制{file.contentKind === 'text' ? '文字' : '图片'}</button></div></div>
    </div>
  </dialog>;
}
