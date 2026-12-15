'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowDownWideNarrow, Check, ChevronDown, Clock3, Copy, Ellipsis, Eye, Fingerprint, Inbox, LoaderCircle, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { clipboardKind } from '../clipboard/copy-content.mjs';
import type { FileRecord } from '../shared/file-record';
import { bytesLabel, FileIcon, Menu, timeLabel } from './desk-ui';

export type BatchDownload = { completed: number; count: number; received: number; size: number; phase: string };

type Props = {
  files: FileRecord[];
  loading: boolean;
  lastUpdated: number | null;
  downloads: Record<string, string>;
  batch: BatchDownload | null;
  copying: Record<string, boolean>;
  deleting: Set<string>;
  inBatch(id: string): boolean;
  refresh(): Promise<void>;
  onCopy(file: FileRecord): void;
  onDownload(file: FileRecord): void;
  onCancelDownload(id: string): void;
  onBatchDownload(files: FileRecord[]): void;
  onCancelBatch(): void;
  onDelete(files: FileRecord[]): void;
  onPreview(file: FileRecord): void;
  onNotice(message: string): void;
};

const filters = { all: '全部', file: '文件', text: '文字', image: '图片' };
const sorts = { recent: '最新优先', oldest: '最早优先', large: '大小优先', name: '按名称' };
const filterKeys = Object.keys(filters) as (keyof typeof filters)[];
const sortKeys = Object.keys(sorts) as (keyof typeof sorts)[];
const MAX_PREVIEW = 32 * 1024 ** 2;
const PERCENT = 100;
const REFRESH_MIN_MS = 500;
const updateClock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai' });

function BatchProgress({ batch, cancel }: { batch: BatchDownload; cancel(): void }) {
  const portion = batch.size ? batch.received / batch.size : batch.completed / batch.count;
  return <div className="batch-download-status" role="status">
    <div>
      <strong><LoaderCircle size={15} className="spin" />批量下载 · {batch.completed} / {batch.count} 项已校验</strong>
      <p>{batch.phase}</p>
      <small>{bytesLabel(batch.received)} / {bytesLabel(batch.size)} · 合并为 ZIP</small>
      <div className="bar"><i style={{ width: Math.floor(portion * PERCENT) + '%' }} /></div>
    </div>
    <button className="mutebtn" onClick={cancel}><X size={15} />取消批量下载</button>
  </div>;
}

function Details({ file, download, close }: { file: FileRecord; download(): void; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const code = useRef<HTMLElement>(null);
  const [status, setStatus] = useState('');
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const copyHash = () => {
    void Promise.resolve().then(() => navigator.clipboard.writeText(file.sha256)).then(
      () => setStatus('校验码已复制'),
      () => {
        if (code.current) window.getSelection()?.selectAllChildren(code.current);
        setStatus('请手动复制选中的校验码');
      }
    );
  };
  return <dialog ref={ref} aria-labelledby="details-title" onCancel={close}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div>
      <div className="dialoghead"><h2 id="details-title">文件详情</h2>
        <button className="iconbtn" aria-label="关闭详情" onClick={close}><X size={19} /></button>
      </div>
      <div className="dialogbody">
        <div className="filedata"><FileIcon name={file.name} image={file.contentKind === 'image'} />
          <div><strong>{file.name}</strong><p>{bytesLabel(file.size)} · {timeLabel(file.createdAt)}</p></div>
        </div>
        <div className="hash-title">SHA-256 <button className="link" onClick={copyHash}><Copy size={15} />复制校验码</button></div>
        <code ref={code}>{file.sha256}</code><p role="status">{status}</p>
      </div>
      <div className="dialogfoot"><button className="button" onClick={close}>关闭</button>
        <button className="primary" onClick={() => { close(); download(); }}><ArrowDownToLine size={16} />下载并校验</button>
      </div>
    </div>
  </dialog>;
}

export default function FilePanel(props: Props) {
  const { files, loading, lastUpdated, downloads, copying, deleting, batch } = props;
  const [filter, setFilter] = useState<keyof typeof filters>('all');
  const [order, setOrder] = useState<keyof typeof sorts>('recent');
  const [query, setQuery] = useState('');
  const [checked, setChecked] = useState(new Set<string>());
  const [details, setDetails] = useState<FileRecord | null>(null);
  const [spinning, setSpinning] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || !search.current?.offsetWidth) return;
      if (document.querySelector('dialog[open]') || (event.target as Element).closest('input, textarea, [contenteditable]')) return;
      event.preventDefault();
      search.current.select();
      search.current.focus();
    };
    document.addEventListener('keydown', focusSearch);
    return () => document.removeEventListener('keydown', focusSearch);
  }, []);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [filter, order, query]);

  const term = query.trim().toLowerCase();
  const visible = files.filter(file => (filter === 'all' || filter === (file.contentKind ?? 'file'))
    && file.name.toLowerCase().includes(term));
  visible.sort((a, b) => {
    if (order === 'name') return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
    if (order === 'large') return b.size - a.size;
    return order === 'recent' ? b.createdAt.localeCompare(a.createdAt) : a.createdAt.localeCompare(b.createdAt);
  });
  const totalSize = visible.reduce((sum, file) => sum + file.size, 0);
  const available = (file: FileRecord) => !downloads[file.id] && !copying[file.id] && !deleting.has(file.id);
  const selectable = visible.filter(available);
  const selected = visible.filter(file => checked.has(file.id));
  const allChecked = selectable.length > 0 && selectable.every(file => checked.has(file.id));
  const blocked = selected.some(file => !available(file));
  const searchFor = (text: string) => {
    setQuery(text);
    setChecked(new Set());
  };
  const refreshList = async () => {
    setSpinning(true);
    await Promise.all([props.refresh(), new Promise(resolve => setTimeout(resolve, REFRESH_MIN_MS))]);
    setSpinning(false);
  };
  const copyName = (file: FileRecord) => {
    void Promise.resolve().then(() => navigator.clipboard.writeText(file.name)).then(
      () => props.onNotice('文件名已复制'), () => props.onNotice('浏览器未允许复制，请在文件详情中手动复制')
    );
  };
  const selectAll = <input type="checkbox" aria-label="全选当前列表" checked={allChecked} disabled={!selectable.length && !selected.length}
    ref={element => { if (element) element.indeterminate = !!selected.length && !allChecked; }}
    onChange={() => setChecked(allChecked ? new Set() : new Set(selectable.map(file => file.id)))} />;

  return <section className="panel files" aria-labelledby="files-title">
    <div className="fileshead">
      <h2 className="paneltitle" id="files-title">待取内容 <span className="pill">{files.length}</span></h2>
      <div className="tools">
        <div className="search" onClick={() => search.current?.focus()}>
          <Search size={16} />
          <input type="search" ref={search} placeholder="搜索文件名" aria-label="搜索文件名" value={query} autoComplete="off"
            onChange={event => searchFor(event.target.value)} onKeyDown={event => {
              if (event.key === 'Escape') { searchFor(''); search.current?.blur(); }
            }} />
          {query ? <button aria-label="清空搜索" onClick={() => searchFor('')}><X size={16} /></button> : <kbd>/</kbd>}
        </div>
        <button className="iconbtn" disabled={spinning} onClick={() => void refreshList()} aria-label="刷新文件列表" title="刷新文件列表">
          <RefreshCw size={17} className={spinning ? 'spin' : ''} />
        </button>
      </div>
    </div>
    <div className="filesnav">
      <div className="filters" role="group" aria-label="内容类型">
        {filterKeys.map(key => <button key={key} aria-pressed={filter === key} onClick={() => {
          setFilter(key); setChecked(new Set());
        }}>{filters[key]}</button>)}
      </div>
      <Menu label="排序方式" className="sort" trigger={<><ArrowDownWideNarrow size={16} />{sorts[order]}<ChevronDown size={14} /></>}>
        {sortKeys.map(key => <button key={key} onClick={() => setOrder(key)} className={order === key ? 'on' : ''}>
          {sorts[key]}{key === order && <Check size={16} />}
        </button>)}
      </Menu>
    </div>
    {selected.length > 0 ? <div className="bulk">
      {selectAll}<button title="取消选择" onClick={() => setChecked(new Set())}>已选 {selected.length} 项<X size={14} /></button>
      <button className="download" disabled={!!batch || blocked} onClick={() => props.onBatchDownload(selected)}>
        <ArrowDownToLine size={16} />下载所选
      </button>
      <button className="danger" disabled={blocked} onClick={() => props.onDelete(selected)}>
        <Trash2 size={16} />删除所选
      </button>
    </div> : <div className="thead tablegrid">
      {selectAll}<span>名称</span><span className="size">大小</span><span className="date">发送时间</span><span>操作</span>
    </div>}
    {batch && <BatchProgress batch={batch} cancel={props.onCancelBatch} />}
    <div className="filelist" ref={list} aria-label="待取列表">
      {loading ? <div className="empty"><LoaderCircle size={30} className="spin" />正在读取内容…</div>
        : !visible.length && <div className="empty">
          <Inbox size={44} strokeWidth={1.4} />
          <b>{files.length ? '没有匹配的内容' : '还没有待取内容'}</b>
          {files.length ? <button onClick={() => { setFilter('all'); searchFor(''); }}>查看全部</button>
            : <p>发送的文件、文字和图片会显示在这里。</p>}
        </div>}
      {visible.map(file => {
        const selectedFile = checked.has(file.id);
        const busy = !!downloads[file.id];
        const canDownload = !busy && !deleting.has(file.id);
        const kind = file.size <= MAX_PREVIEW ? clipboardKind(file) : null;
        const open = () => kind ? props.onPreview({ ...file, contentKind: kind }) : setDetails(file);
        const when = timeLabel(file.createdAt);
        return <article className={selectedFile ? 'filerow tablegrid marked' : 'filerow tablegrid'} key={file.id}>
          <input type="checkbox" aria-label={`选择 ${file.name}`} checked={selectedFile} disabled={!available(file)}
            onChange={() => setChecked(previous => {
              const next = new Set(previous);
              if (selectedFile) next.delete(file.id); else next.add(file.id);
              return next;
            })} />
          <button className="filebutton" title={file.name} aria-label={`查看 ${file.name}`} onClick={open}>
            <FileIcon name={file.name} image={file.contentKind === 'image'} />
            <span className="identity"><b className="name">{file.name}</b>
              <span className="metamobile">{bytesLabel(file.size)}<span className="mobiletime"> · {when}</span></span>
              {busy && <span className="downloadstate" role="status">{downloads[file.id]}</span>}
            </span>
          </button>
          <span className="size">{bytesLabel(file.size)}</span><time className="date" dateTime={file.createdAt}>{when}</time>
          <div className="actions">
            {busy ? <button className="quick" disabled={props.inBatch(file.id)} aria-label={`取消下载 ${file.name}`}
              onClick={() => props.onCancelDownload(file.id)}>
              {props.inBatch(file.id) ? <><LoaderCircle size={16} className="spin" />打包</> : <><X size={16} />取消</>}
            </button> : kind ? <button className="quick" aria-label={`复制${kind === 'text' ? '文字' : '图片'} ${file.name}`}
              disabled={!!copying[file.id] || deleting.has(file.id)} onClick={() => props.onCopy(file)}>
              {copying[file.id] ? <LoaderCircle size={16} className="spin" /> : <Copy size={16} />}复制
            </button> : <button className="quick" aria-label={`下载并校验 ${file.name}`} disabled={!canDownload}
              onClick={() => props.onDownload(file)}><ArrowDownToLine size={16} />下载</button>}
            <Menu label={`${file.name} 的更多操作`} className="iconbtn more" trigger={<Ellipsis size={19} />}>
              {kind && <button onClick={open}><Eye size={16} />查看内容</button>}
              {kind && <button disabled={!canDownload} onClick={() => props.onDownload(file)}><ArrowDownToLine size={16} />下载并校验</button>}
              <button onClick={() => setDetails(file)}><Fingerprint size={16} />文件详情</button>
              <button onClick={() => copyName(file)}><Copy size={16} />复制文件名</button>
              <div className="line" />
              <button className="danger" aria-label={`删除 ${file.name}`} disabled={!available(file)}
                onClick={() => props.onDelete([file])}><Trash2 size={16} />删除</button>
            </Menu>
          </div>
        </article>;
      })}
    </div>
    <div className="listfoot"><span className="counter">共 {visible.length} 项 · {bytesLabel(totalSize)}</span>
      {lastUpdated && <span className="entry"><Clock3 size={15} />更新于 {updateClock.format(lastUpdated)}</span>}
    </div>
    {details && <Details file={details} close={() => setDetails(null)} download={() => props.onDownload(details)} />}
  </section>;
}
