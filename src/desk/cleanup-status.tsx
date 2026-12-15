'use client';

import { useState } from 'react';
import { LoaderCircle, RefreshCw } from 'lucide-react';

export type Cleanup = { id: string; name: string; createdAt: string; localState: 'pending' | 'done'; remoteState: 'pending' | 'running' | 'retrying' | 'done'; attempts: number; error?: string; localError?: string };

export default function CleanupStatus({ items, onRetry }: { items: Cleanup[]; onRetry(id: string): Promise<void> }) {
  const [expanded, setExpanded] = useState(false);
  const [retrying, setRetrying] = useState(new Set<string>());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const retry = async (id: string) => {
    setRetrying(current => new Set(current).add(id));
    try {
      await onRetry(id);
      setErrors(current => { const next = { ...current }; delete next[id]; return next; });
    } catch (error) { setErrors(current => ({ ...current, [id]: error instanceof Error ? error.message : '重试请求未送达' })); }
    finally { setRetrying(current => { const next = new Set(current); next.delete(id); return next; }); }
  };
  const activeItems = items.filter(item => item.localState !== 'done' || item.remoteState !== 'done');
  if (!activeItems.length) return null;
  const visibleItems = expanded ? activeItems : activeItems.slice(0, 3);
  return <section className="queue cleanup-queue" aria-labelledby="cleanup-title">
    <div className="queue-heading"><h3 id="cleanup-title">清理状态 <span>{activeItems.length} 项待清理</span></h3>{activeItems.length > 3 && <button type="button" aria-expanded={expanded} aria-controls="cleanup-items" onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : `展开全部（${activeItems.length}）`}</button>}</div>
    <p className="pending-help">服务端后台清理并自动重试，完成后记录自动移除；未完成任务会在下次访问时继续。</p>
    <div id="cleanup-items">{visibleItems.map(item => {
      return <div className="pending-upload cleanup-item" key={item.id}>
        <div><span className="pending-name">{item.name}</span><p className="cleanup-state" role="status"><LoaderCircle className="spin" size={13} />{item.localState === 'done' ? '页面已移除' : '页面正在移除'} · {item.remoteState === 'done' ? '服务端已清理' : item.remoteState === 'running' ? '正在清理服务端' : item.remoteState === 'retrying' ? '服务端等待自动重试' : '服务端等待清理'}</p>{(errors[item.id] || item.localError || item.error) && <p className="inline-error" role="alert">{errors[item.id] || item.localError || item.error}</p>}</div>
        {item.remoteState !== 'running' && <button className="cancel-pending" disabled={retrying.has(item.id)} onClick={() => void retry(item.id)} aria-label={`立即重试清理 ${item.name}`}><RefreshCw size={13} className={retrying.has(item.id) ? 'spin' : ''} /><span>立即重试</span></button>}
      </div>;
    })}</div>
  </section>;
}
