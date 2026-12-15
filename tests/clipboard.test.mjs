import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { imageNote, insertPastedText, namedNote, pastedImageFiles, textNote, verifiedBlob } from '../src/clipboard/clipboard-files.mjs';

test('pasted text preserves Unicode, whitespace, and line endings as UTF-8', async () => {
  const text = '第一行\r\n  缩进\tERROR\n图片说明 😀\n';
  const note = textNote(text);
  assert.equal(note.type, 'text/plain;charset=utf-8');
  assert.ok(note.name.endsWith('.txt'));
  assert.deepEqual(Buffer.from(await note.arrayBuffer()), Buffer.from(text, 'utf8'));
  assert.deepEqual(insertPastedText('前AB后', 1, 3, '中\n文'), { text: '前中\n文后', caret: 4 });
});

test('clipboard images are preserved byte for byte and are not duplicated', async () => {
  const bytes = new Uint8Array([137,80,78,71,0,255,13,10]);
  const original = new File([bytes], 'image.png', { type: 'image/png' });
  const renamed = imageNote(original);
  assert.equal(renamed.type, 'image/png');
  assert.deepEqual(new Uint8Array(await renamed.arrayBuffer()), bytes);
  const clipboard = { items: [{ kind: 'string', getAsFile: () => null }, { kind: 'file', getAsFile: () => original }], files: [original] };
  assert.deepEqual(pastedImageFiles(clipboard), [original]);
  assert.deepEqual(pastedImageFiles({ items: [], files: [original] }), [original]);
  assert.throws(() => imageNote(new File(['<svg/>'], 'test.svg', { type: 'image/svg+xml' })));
});

test('optional names preserve note bytes, format, and default names', async () => {
  for (const original of [textNote('保留原文\r\n  中文 😀'), imageNote(new File([new Uint8Array([137,80,78,71,0,255,13,10])], 'test.png', { type: 'image/png' }))]) {
    const suffix = original.name.match(/\.[^.]+$/)[0];
    assert.equal(namedNote(original, '   '), original);
    const renamed = namedNote(original, '问题记录');
    assert.equal(renamed.name, `问题记录${suffix}`);
    assert.equal(renamed.type, original.type); assert.equal(renamed.lastModified, original.lastModified);
    assert.deepEqual(Buffer.from(await renamed.arrayBuffer()), Buffer.from(await original.arrayBuffer()));
    assert.equal(namedNote(original, `问题记录${suffix}`).name, renamed.name);
  }
});

test('preview requires the full content to pass SHA-256 and length checks', async () => {
  const originalFetch = globalThis.fetch;
  const bytes = Buffer.from('已校验的文字\r\n');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const record = { id: 'test', size: bytes.length, mime: 'text/plain;charset=utf-8', sha256 };
  try {
    globalThis.fetch = async () => new Response(bytes, { headers: { 'x-file-sha256': sha256 } });
    const blob = await verifiedBlob(record);
    assert.equal(await blob.text(), bytes.toString('utf8'));
    const changed = Buffer.from(bytes); changed[0] ^= 1;
    globalThis.fetch = async () => new Response(changed, { headers: { 'x-file-sha256': sha256 } });
    await assert.rejects(verifiedBlob(record), /完整性校验失败/);
    globalThis.fetch = async () => new Response(bytes.subarray(1), { headers: { 'x-file-sha256': sha256 } });
    await assert.rejects(verifiedBlob(record), /完整性校验失败/);
  } finally { globalThis.fetch = originalFetch; }
});
