'use client';

import { useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent } from 'react';
import { FolderOpen, Send, UploadCloud, X } from 'lucide-react';
import { imageNote, insertPastedText, namedNote, pastedImageFiles, textNote } from '../clipboard/clipboard-files.mjs';
import { supportsImage } from '../shared/image-types.mjs';

type DraftImage = { id: string; file: File; url: string };
type Entry = { file: File; contentKind: 'text' | 'image' };
export default function SendComposer({ direct, onSend, onFiles, onError }: { direct: boolean; onSend(entries: Entry[]): void; onFiles(files: File[]): void; onError(message: string): void }) {
  const [text, setText] = useState('');
  const [images, setImages] = useState<DraftImage[]>([]);
  const [pending, setPending] = useState<Entry[] | null>(null);
  const [names, setNames] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const namingDialog = useRef<HTMLDialogElement>(null);
  const imageRefs = useRef<DraftImage[]>([]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  useEffect(() => () => imageRefs.current.forEach(image => URL.revokeObjectURL(image.url)), []);
  useEffect(() => {
    if (!pending) return;
    const element = namingDialog.current;
    element?.showModal(); element?.querySelector<HTMLInputElement>('input')?.select();
    return () => { if (element?.open) element.close(); };
  }, [pending]);
  const setDraftImages = (next: DraftImage[]) => { imageRefs.current = next; setImages(next); };
  const removeImage = (id: string) => {
    const image = imageRefs.current.find(item => item.id === id);
    if (image) URL.revokeObjectURL(image.url);
    setDraftImages(imageRefs.current.filter(item => item.id !== id));
  };
  const clear = () => { imageRefs.current.forEach(image => URL.revokeObjectURL(image.url)); setDraftImages([]); setText(''); };
  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer.types).includes('Files');
  const resetDrag = () => { dragDepth.current = 0; setDragging(false); };
  const drop = (event: DragEvent<HTMLDivElement>) => {
    resetDrag();
    if (!hasFiles(event)) return;
    event.preventDefault(); event.stopPropagation();
    const directory = Array.from(event.dataTransfer.items).some(item => typeof item.webkitGetAsEntry === 'function' && item.webkitGetAsEntry()?.isDirectory);
    if (directory) { onError('请拖入文件；文件夹请先打包后上传'); return; }
    const files = Array.from(event.dataTransfer.files);
    if (files.length) onFiles(files);
  };
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = pastedImageFiles(event.clipboardData) as File[];
    if (!pasted.length) return;
    event.preventDefault();
    const accepted = pasted.filter(file => supportsImage(file.type));
    if (accepted.length !== pasted.length) onError('支持粘贴 PNG、JPEG、WebP、GIF、BMP 和 AVIF 图片');
    const additions = accepted.map(source => {
      const file = imageNote(source);
      return { id: crypto.randomUUID(), file, url: URL.createObjectURL(file) };
    });
    setDraftImages([...imageRefs.current, ...additions]);
    const plain = event.clipboardData.getData('text/plain');
    if (plain) {
      const element = event.currentTarget;
      const next = insertPastedText(text, element.selectionStart, element.selectionEnd, plain);
      setText(next.text);
      requestAnimationFrame(() => textarea.current?.setSelectionRange(next.caret, next.caret));
    }
  };
  const send = () => {
    if (pending) return;
    const entries: Entry[] = [];
    if (text.length) entries.push({ file: textNote(text), contentKind: 'text' });
    entries.push(...imageRefs.current.map(image => ({ file: image.file, contentKind: 'image' as const })));
    if (!entries.length) { textarea.current?.focus(); return; }
    setNames(entries.map(() => ''));
    setPending(entries);
  };
  const closeNaming = () => {
    namingDialog.current?.close(); setPending(null);
    requestAnimationFrame(() => textarea.current?.focus());
  };
  const confirmSend = () => {
    if (!pending) return;
    onSend(pending.map((entry, index) => ({ ...entry, file: namedNote(entry.file, names[index] ?? '') })));
    closeNaming(); clear();
  };
  const editing = !!text || !!images.length;
  const limit = direct ? '单个文件最大 100 MB' : '单个文件最大 2 GiB';
  return <div className="send-composer">
    <div className={['drop', editing && 'editing', images.length && 'withpics', dragging && 'drag'].filter(Boolean).join(' ')}
      onDragEnter={event => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth.current++;
        setDragging(true);
      }}
      onDragOver={event => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDragging(true);
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDragging(false);
      }}
      onDragEnd={resetDrag} onDrop={drop}>
      <div className="cover" aria-hidden="true">
        <img src="/paper-plane.svg" className="art" alt="" />
        <strong>拖入文件，或点击输入</strong>
        <p>支持粘贴文字和图片</p>
      </div>
      <textarea ref={textarea} aria-label="输入文字、粘贴图片或拖入文件" spellCheck={false}
        placeholder="输入文字，或按 Ctrl + V 粘贴图片…" value={text}
        onChange={event => setText(event.target.value)} onPaste={paste}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return;
          event.preventDefault();
          send();
        }} />
      {images.length > 0 && <div className="picturelist" aria-label="待发送图片">
        {images.map((image, index) => <div className="pictureitem" key={image.id}>
          <img src={image.url} alt={`待发送图片 ${index + 1}`} />
          <button aria-label={`移除图片 ${index + 1}`} onClick={() => removeImage(image.id)}><X size={14} /></button>
        </div>)}
      </div>}
      <input ref={fileInput} type="file" multiple hidden aria-label="选择要上传的文件"
        onChange={event => {
          if (event.target.files?.length) onFiles(Array.from(event.target.files));
          event.target.value = '';
        }} />
      <button type="button" className="browse" title={limit}
        onMouseDown={event => event.preventDefault()} onClick={() => fileInput.current?.click()}>
        <FolderOpen size={17} />选择文件
      </button>
      <div className="editorbar">
        <span>{text.length.toLocaleString()} 字符{images.length ? ` · ${images.length} 张` : ''}</span>
        <button type="button" disabled={!editing} onClick={clear}>清空</button>
      </div>
      {dragging && <div className="draglayer" role="status"><UploadCloud size={34} />松开鼠标，立即上传文件</div>}
    </div>
    <button className="primary send" onClick={send} aria-label="发送内容">
      <Send size={18} />发送<kbd>Ctrl ↵</kbd>
    </button>
    {pending && <dialog ref={namingDialog} className="content-dialog name-dialog" aria-labelledby="paste-name-title" onCancel={event => { event.preventDefault(); closeNaming(); }} onClick={event => { if (event.target === event.currentTarget) closeNaming(); }}>
      <form className="content-dialog-inner" onSubmit={event => { event.preventDefault(); confirmSend(); }}>
        <div className="content-dialog-heading"><div><p>可选填名称，留空使用默认名称</p><h2 id="paste-name-title">命名内容</h2></div><button type="button" aria-label="关闭命名窗口" onClick={closeNaming}><X size={20} /></button></div>
        <div className="name-dialog-body">{pending.map((entry, index) => <label className="name-field" key={index}><span>{entry.contentKind === 'text' ? '文字' : '图片'}名称{pending.length > 1 ? ` ${index + 1}` : ''}（可选）</span><div className="name-input"><input type="text" maxLength={180} autoComplete="off" value={names[index] ?? ''} placeholder={entry.file.name.replace(/\.[^.]+$/, '')} onChange={event => setNames(current => current.map((value, position) => position === index ? event.target.value : value))} /><span>{entry.file.name.match(/\.[^.]+$/)?.[0]}</span></div></label>)}</div>
        <div className="content-dialog-footer"><span className="content-copy-status">自动保留文件后缀</span><div className="content-dialog-actions"><button type="button" className="download-button preview-button" onClick={closeNaming}>取消</button><button type="submit" className="primary-button"><Send size={15} />确认发送</button></div></div>
      </form>
    </dialog>}
  </div>;
}
