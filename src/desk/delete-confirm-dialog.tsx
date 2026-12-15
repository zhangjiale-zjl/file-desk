'use client';

import { useEffect, useRef, useState } from 'react';
import { LoaderCircle, Trash2, X } from 'lucide-react';
import type { FileRecord } from '../shared/file-record';

type DeleteResult = { deleted: FileRecord[]; failed: { file: FileRecord; error: string }[] };
type Props = { files: FileRecord[] | null; onClose(): void; onConfirm(files: FileRecord[], onProgress: (completed: number, total: number) => void): Promise<DeleteResult> };

export default function DeleteConfirmDialog({ files, onClose, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);
  const [remaining, setRemaining] = useState<FileRecord[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState({ completed: 0, total: 0 });
  const [deleted, setDeleted] = useState(0);
  useEffect(() => {
    if (!files) return;
    setRemaining(files); setErrors({}); setDeleted(0); setBusy(false); busyRef.current = false;
    setProgress({ completed: 0, total: files.length });
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    cancel.current?.focus();
    return () => element?.close();
  }, [files]);
  const close = () => { if (!busyRef.current) onClose(); };
  const confirmDelete = async () => {
    if (busyRef.current || !remaining.length) return;
    busyRef.current = true; setBusy(true); setErrors({}); setProgress({ completed: 0, total: remaining.length });
    try {
      const result = await onConfirm(remaining, (completed, total) => setProgress({ completed, total }));
      setDeleted(count => count + result.deleted.length);
      setRemaining(result.failed.map(item => item.file));
      setErrors(Object.fromEntries(result.failed.map(item => [item.file.id, item.error])));
      if (!result.failed.length) onClose();
    } catch (error) {
      setErrors(Object.fromEntries(remaining.map(file => [file.id, error instanceof Error ? error.message : '删除失败，请重试'])));
    } finally { busyRef.current = false; setBusy(false); }
  };
  if (!files) return null;
  const failed = Object.keys(errors).length > 0;
  return <dialog ref={dialog} className="content-dialog delete-dialog" aria-labelledby="delete-title" aria-describedby="delete-description" onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="content-dialog-inner">
      <div className="content-dialog-heading"><div><p>删除内容</p><h2 id="delete-title">{failed ? `${remaining.length} 项内容删除失败` : `确认删除 ${remaining.length} 项内容？`}</h2></div><button aria-label="关闭删除窗口" disabled={busy} onClick={close}><X size={20} /></button></div>
      <div className="delete-dialog-body">
        <p id="delete-description">确认后立即从页面移除，文件与上传分片在服务端后台清理，失败时自动重试。</p>
        <ul className="delete-file-list">{remaining.map(file => <li key={file.id}><span>{file.name}</span>{errors[file.id] && <small>{errors[file.id]}</small>}</li>)}</ul>
        <p className="delete-status" role={failed ? 'alert' : 'status'}>{busy ? `正在删除 ${progress.completed} / ${progress.total} 项…` : failed ? `已删除 ${deleted} 项，失败项可重试。` : `共 ${remaining.length} 项内容`}</p>
      </div>
      <div className="content-dialog-footer delete-dialog-footer"><div className="content-dialog-actions"><button ref={cancel} className="download-button preview-button" disabled={busy} onClick={close}>{failed ? '关闭' : '取消'}</button><button className="danger-button" disabled={busy} onClick={() => void confirmDelete()}>{busy ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />}{busy ? '正在删除…' : failed ? '重试失败项' : '确认删除'}</button></div></div>
    </div>
  </dialog>;
}
