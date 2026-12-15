// Incremental SHA-256 keeps hashing memory independent of file size.
const K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
]);
const rotate = (value, bits) => (value >>> bits) | (value << (32 - bits));

export class Sha256 {
  constructor() {
    this.state = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
    this.buffer = new Uint8Array(64);
    this.view = new DataView(this.buffer.buffer);
    this.words = new Uint32Array(64);
    this.position = 0;
    this.length = 0;
    this.finished = false;
  }
  update(data) {
    if (this.finished) throw new Error('SHA-256 is already finalized');
    this.length += data.byteLength;
    let offset = 0;
    if (this.position) {
      const count = Math.min(64 - this.position, data.byteLength - offset);
      this.buffer.set(data.subarray(offset, offset + count), this.position);
      offset += count;
      this.position += count;
      if (this.position === 64) { this.block(); this.position = 0; }
    }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    while (offset + 64 <= data.byteLength) { this.block(view, offset); offset += 64; }
    if (offset < data.byteLength) {
      const remaining = data.subarray(offset);
      this.buffer.set(remaining, this.position); this.position += remaining.length;
    }
    return this;
  }
  block(view = this.view, offset = 0) {
    const w = this.words;
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      const s0 = rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3);
      const s1 = rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a,b,c,d,e,f,g,h] = this.state;
    for (let i = 0; i < 64; i++) {
      const s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choice = (e & f) ^ (~e & g);
      const t1 = (h + s1 + choice + K[i] + w[i]) >>> 0;
      const s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + majority) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    const state = this.state;
    state[0] = (state[0] + a) >>> 0; state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0; state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0; state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0; state[7] = (state[7] + h) >>> 0;
  }
  hex() {
    if (this.finished) throw new Error('SHA-256 is already finalized');
    const bits = this.length * 8;
    this.buffer[this.position++] = 0x80;
    if (this.position > 56) {
      this.buffer.fill(0, this.position); this.block(); this.position = 0;
    }
    this.buffer.fill(0, this.position, 56);
    const view = new DataView(this.buffer.buffer);
    view.setUint32(56, Math.floor(bits / 0x100000000), false);
    view.setUint32(60, bits >>> 0, false);
    this.block();
    this.finished = true;
    return [...this.state].map(value => value.toString(16).padStart(8, '0')).join('');
  }
}

export const hexBytes = buffer => [...new Uint8Array(buffer)].map(value => value.toString(16).padStart(2, '0')).join('');
