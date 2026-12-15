import { abortable } from '../shared/abortable.mjs';

/** @template T */
export class UploadRunner {
  /** @param {{ next: () => T | undefined; key: (job: T) => string; run: (job: T, signal: AbortSignal) => Promise<unknown>; onError: (job: T, error: unknown, signal: AbortSignal) => void }} options */
  constructor(options) {
    this.options = options;
    /** @type {{ key: string; controller: AbortController } | null} */
    this.active = null;
    /** @type {Promise<void> | null} */
    this.pending = null;
    this.stopped = false;
  }
  kick() {
    if (this.stopped || this.pending) return this.pending;
    this.pending = this.drain().finally(() => {
      this.pending = null;
      if (!this.stopped && this.options.next()) this.kick();
    });
    return this.pending;
  }
  async drain() {
    while (!this.stopped) {
      const job = this.options.next();
      if (!job) break;
      const active = { key: this.options.key(job), controller: new AbortController() };
      this.active = active;
      const signal = active.controller.signal;
      try {
        await abortable(Promise.resolve().then(() => { signal.throwIfAborted(); return this.options.run(job, signal); }), signal);
      } catch (error) {
        if (!this.stopped) this.options.onError(job, error, signal);
      } finally {
        active.controller.abort(new DOMException('Upload attempt finished', 'AbortError'));
        if (this.active === active) this.active = null;
      }
    }
  }
  abort(key) {
    if (this.active?.key === key) this.active.controller.abort(new DOMException('Upload stopped', 'AbortError'));
  }
  stop() {
    this.stopped = true;
    this.active?.controller.abort(new DOMException('Page closed', 'AbortError'));
  }
}
