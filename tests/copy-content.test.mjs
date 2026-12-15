import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { copyContent } from '../src/clipboard/copy-content.mjs';
import { verifiedBlob } from '../src/clipboard/clipboard-files.mjs';

async function withClipboard(run) {
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const previousItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
  const requests = [], clipboard = [];
  Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: class { constructor(data) { this.data = data; } } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { write(items) {
    requests.push(items);
    const [mime, content] = Object.entries(items[0].data)[0];
    return Promise.resolve(content).then(blob => { clipboard.push({ mime, blob }); });
  } } } });
  try { await run({ requests, clipboard }); }
  finally {
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator); else delete globalThis.navigator;
    if (previousItem) Object.defineProperty(globalThis, 'ClipboardItem', previousItem); else delete globalThis.ClipboardItem;
  }
}

test('one-click copy starts in the user gesture and waits for the original Unicode text', async () => {
  await withClipboard(async ({ requests, clipboard }) => {
    let receive;
    const loading = new Promise(resolve => { receive = resolve; });
    const operation = copyContent('text', () => loading);
    assert.equal(requests.length, 1, 'clipboard access must start before the network finishes');
    assert.equal(clipboard.length, 0, 'pending content must not replace the clipboard');
    const original = '原始日志\r\n  缩进\tERROR 😀\n';
    receive(new Blob([original], { type: 'text/plain;charset=utf-8' }));
    await operation;
    assert.equal(clipboard[0].mime, 'text/plain');
    assert.equal(await clipboard[0].blob.text(), original);
  });
});

test('copy rejects corrupt or invalid UTF-8 content before publishing it to the clipboard', async () => {
  await withClipboard(async ({ clipboard }) => {
    const previousFetch = globalThis.fetch;
    const bytes = Buffer.from('已校验日志\r\n');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const file = { id: 'copy-test', size: bytes.length, sha256, mime: 'text/plain;charset=utf-8' };
    try {
      const corrupted = Buffer.from(bytes); corrupted[0] ^= 1;
      globalThis.fetch = async () => new Response(corrupted, { headers: { 'x-file-sha256': sha256 } });
      await assert.rejects(copyContent('text', () => verifiedBlob(file)), /完整性校验失败/);
      await assert.rejects(copyContent('text', () => Promise.resolve(new Blob([new Uint8Array([0xff, 0xfe, 0xff])]))), TypeError);
      assert.equal(clipboard.length, 0);
    } finally { globalThis.fetch = previousFetch; }
  });
});
