'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDownToLine, ArrowLeft, Check, CircleHelp, Clock3, FileArchive, FileCode2, FileImage, FileSpreadsheet,
  FileTerminal, FileText, LockKeyhole, Moon, Sun, X,
} from 'lucide-react';

const THEME_KEY = 'file-desk:theme:v1';
const EDGE_SPACE = 10;
const MENU_OFFSET = 6;
const dateParts = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const DAY_MS = 86_400_000;
const KILO = 1000;
const MEGA = KILO ** 2;
const GIGA = KILO ** 3;

export function bytesLabel(bytes: number) {
  if (bytes < KILO) return bytes + ' B';
  const unit = bytes < MEGA ? KILO : bytes < GIGA ? MEGA : GIGA;
  const precision = unit === GIGA ? 2 : 1;
  const suffix = unit === KILO ? 'KB' : unit === MEGA ? 'MB' : 'GB';
  return Number((bytes / unit).toFixed(precision)) + ' ' + suffix;
}

export function timeLabel(value: string) {
  const date = new Date(value);
  const day = dateParts.format(date);
  const now = Date.now();
  const label = day === dateParts.format(now) ? '今天' : day === dateParts.format(now - DAY_MS) ? '昨天' : day.substring('yyyy-'.length).replace('-', '/');
  return label + ' ' + clock.format(date);
}

export function FileIcon({ name, image }: { name: string; image?: boolean }) {
  const [Glyph, style] = image ? [FileImage, 'photo'] as const
    : /\.(zip|7z|rar|gz|tar|bz2|xz|zst)$/i.test(name) ? [FileArchive, 'archive'] as const
    : /\.(xls[xm]?|csv|tsv)$/i.test(name) ? [FileSpreadsheet, 'sheet'] as const
    : /\.(log|out|err)(\.\d+)?$/i.test(name) ? [FileTerminal, 'log'] as const
    : /\.(json|py|js|sh|css|html|ts|toml|sql|yaml|yml)$/i.test(name) ? [FileCode2, 'code'] as const
    : [FileText, /\.pdf$/i.test(name) ? 'pdf' : 'note'] as const;
  return <span className={`fileicon ${style}`} aria-hidden="true"><Glyph strokeWidth={1.6} /></span>;
}

export function Menu({ label, trigger, className, children }: {
  label: string; trigger: ReactNode; className: string; children: ReactNode;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => panel.current?.hidePopover();
    const onScroll = (event: Event) => {
      if (!panel.current?.contains(event.target as Node)) close();
    };
    window.addEventListener('resize', close);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', close);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);
  return <>
    <button ref={button} popoverTarget={id} className={className} aria-label={label} title={label}
      aria-expanded={open}>{trigger}</button>
    <div className="popup" popover="auto" id={id} ref={panel} aria-label={label}
      onToggle={event => {
        const el = event.currentTarget;
        const visible = el.matches(':popover-open');
        setOpen(visible);
        if (!visible || !button.current) return;
        const bounds = button.current.getBoundingClientRect();
        const right = Math.min(bounds.right, window.innerWidth - EDGE_SPACE);
        el.style.left = Math.max(EDGE_SPACE, right - el.offsetWidth) + 'px';
        const above = bounds.bottom + MENU_OFFSET + el.offsetHeight > window.innerHeight - EDGE_SPACE;
        el.style.top = Math.max(EDGE_SPACE, above ? bounds.top - el.offsetHeight - MENU_OFFSET : bounds.bottom + MENU_OFFSET) + 'px';
      }}
      onClick={event => {
        if ((event.target as Element).closest('button')) panel.current?.hidePopover();
      }}>
      {children}
    </div>
  </>;
}

export function DeskHeader({ history, setHistory }: { history: boolean; setHistory(value: boolean): void }) {
  const [dark, setDark] = useState(false);
  const guide = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    void Promise.resolve().then(() => setDark(localStorage.getItem(THEME_KEY) === 'dark')).catch(() => setDark(false));
  }, []);
  const toggleTheme = () => {
    setDark(!dark);
    void Promise.resolve().then(() => localStorage.setItem(THEME_KEY, dark ? 'light' : 'dark')).catch(() => {});
  };
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }, [dark]);
  const themeLabel = dark ? '切换浅色模式' : '切换深色模式';
  return <header className="header">
    <div className="frame">
      <div className="brand">
        <img className="logo" src="/favicon.svg" width="37" height="37" alt="" />
        <h1>文件收发站</h1>
      </div>
      <nav className="topnav" aria-label="主导航">
        <button data-page="desk" className={history ? '' : 'active'} aria-current={!history ? 'page' : undefined}
          onClick={() => setHistory(false)}>收发台</button>
        <button data-page="history" className={history ? 'active' : ''} aria-current={history ? 'page' : undefined}
          onClick={() => setHistory(!history)}>{history ? <span className="mobileback">收发台</span> : null}
          <span className={history ? 'desktoplabel' : ''}>传输记录</span>
        </button>
      </nav>
      <div className="headtools">
        <button className="iconbtn" onClick={toggleTheme} aria-label={themeLabel} title={themeLabel}>
          {dark ? <Sun size={20} /> : <Moon size={20} />}
        </button>
        <button className="iconbtn" onClick={() => guide.current?.showModal()} aria-label="使用帮助" title="使用帮助"><CircleHelp size={20} /></button>
        <a className="iconbtn repo-link" href="https://github.com/zhangjiale-zjl/file-desk"
          target="_blank" rel="noopener noreferrer" aria-label="文件收发站 GitHub 仓库（在新标签页打开）" title="在 GitHub 查看源码">
          <img width="25" height="25" src="/github-mark.png" alt="" />
        </a>
      </div>
    </div>
    <dialog ref={guide} aria-labelledby="guide-title" onClick={event => {
      if (event.target === event.currentTarget) guide.current?.close();
    }}>
      <div>
        <div className="dialoghead"><h2 id="guide-title">使用帮助</h2>
          <button onClick={() => guide.current?.close()} aria-label="关闭帮助" className="iconbtn"><X size={19} /></button>
        </div>
        <div className="dialogbody">
          <p>拖入或选择文件即可发送。点击纸飞机区域输入文字或粘贴图片，发送前可为每项内容命名。</p>
          <p>分片发送支持单个文件最大 2 GiB，直接发送支持最大 100 MB。上传完成后自动校验完整性。</p>
          <p>点击名称可查看内容或文件详情。勾选多项后可打包下载或批量删除。「传输记录」仅显示本页打开期间完成的操作。</p>
          <div className="hotkeys">
            <span>粘贴文字或图片</span><kbd>Ctrl + V</kbd><span>命名并发送</span><kbd>Ctrl + Enter</kbd>
            <span>搜索待取内容</span><kbd>/</kbd><span>关闭弹窗</span><kbd>Esc</kbd>
          </div>
        </div>
      </div>
    </dialog>
  </header>;
}

export type HistoryEntry = { name: string; size: number; time: string; action: '已发送' | '已下载' | '打包下载' };

export function HistoryPanel({ records, onBack, onClear }: { records: HistoryEntry[]; onBack(): void; onClear(): void }) {
  const confirm = useRef<HTMLDialogElement>(null);
  return <section className="panel history">
    <div className="historyhead">
      <h2 className="paneltitle"><button className="iconbtn" aria-label="返回收发台" onClick={onBack}><ArrowLeft size={19} /></button>传输记录</h2>
      <button className="mutebtn" disabled={!records.length} onClick={() => confirm.current?.showModal()}>清空记录</button>
    </div>
    {!records.length && <div className="empty"><Clock3 className="icon" /><b>暂无传输记录</b><p>本页打开后完成的发送和下载会显示在这里。</p></div>}
    {records.map((record, index) => <div className="historyrow" key={record.time + index}>
      <FileIcon name={record.name} />
      <div className="identity"><b title={record.name}>{record.name}</b><small>{bytesLabel(record.size)}</small></div>
      <span className="status">{record.action === '已发送' ? <Check size={16} /> : <ArrowDownToLine size={16} />}{record.action}</span>
      <time className="date" dateTime={record.time}>{timeLabel(record.time)}</time>
    </div>)}
    <dialog ref={confirm} aria-labelledby="clear-history-title">
      <div className="dialoghead"><h2 id="clear-history-title">清空传输记录？</h2></div>
      <div className="dialogbody">待取内容和传输中的任务会继续保留。</div>
      <form className="dialogfoot" method="dialog">
        <button className="button" autoFocus>取消</button>
        <button className="primary red" onClick={onClear}>清空记录</button>
      </form>
    </dialog>
  </section>;
}

export function DeskFooter() {
  return <footer className="pagefoot"><LockKeyhole size={15} />仅当前账号可访问 · 每 5 秒自动刷新</footer>;
}
