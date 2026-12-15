import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { Sha256 } from '../src/shared/sha256.mjs';

test('incremental SHA-256 matches the independent native implementation', () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 127, 128, 129, 96000, 96001, 2_000_003]) {
    const bytes = randomBytes(length);
    const expected = createHash('sha256').update(bytes).digest('hex');
    for (const step of [1, 63, 64, 65, 96000, 2_000_000]) {
      if (length > 100_000 && step === 1) continue;
      const hash = new Sha256();
      for (let offset = 0; offset < bytes.length; offset += step) hash.update(bytes.subarray(offset, offset + step));
      assert.equal(hash.hex(), expected, `length=${length}, step=${step}`);
      assert.throws(() => hash.update(new Uint8Array(1)));
    }
  }
  const hash = new Sha256().update(new TextEncoder().encode('中文日志\r\nERROR: 连接异常\n'));
  assert.equal(hash.hex(), createHash('sha256').update('中文日志\r\nERROR: 连接异常\n').digest('hex'));
});
