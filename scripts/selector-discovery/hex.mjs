export const ADDR_RE = /^0x[0-9a-f]{40}$/;
export const WORD_RE = /^0x[0-9a-f]{64}$/;
export const RAW_WORD_RE = /^[0-9a-f]{64}$/;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const WETH_ADDRESS = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export function word(hex, index, offset = 2) {
  if (typeof hex !== 'string') return undefined;
  const start = offset + index * 64;
  const s = hex.slice(start, start + 64);
  return s.length === 64 && RAW_WORD_RE.test(s) ? s : undefined;
}

export function argWord(hex, index) {
  return word(hex, index, 10);
}

export function words(hex, start, count) {
  if (typeof hex !== 'string' || !/^0x[0-9a-f]*$/.test(hex) || hex.length !== start + count * 64) return undefined;
  return Array.from({ length: count }, (_, i) => hex.slice(start + i * 64, start + (i + 1) * 64));
}

export function uint(w) {
  if (typeof w !== 'string') return undefined;
  if (RAW_WORD_RE.test(w)) return BigInt('0x' + w);
  if (WORD_RE.test(w)) return BigInt(w);
  return undefined;
}

export function sint(w) {
  const u = uint(w);
  return u !== undefined ? BigInt.asIntN(256, u) : undefined;
}

export function abs(x) {
  return x < 0n ? -x : x;
}

export function parseVal(v) {
  return typeof v === 'string' && /^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v) ? BigInt(v) : 0n;
}

export function abiAddr(w) {
  if (typeof w !== 'string') return null;
  const raw = w.startsWith('0x') ? w.slice(2) : w;
  return /^0{24}[0-9a-f]{40}$/.test(raw) ? '0x' + raw.slice(24) : null;
}

export function topicAddr(t) {
  return typeof t === 'string' && t.startsWith('0x') && t.length === 66 ? abiAddr(t.slice(2)) : null;
}

export function isSubPath(parentPath, childPath) {
  return childPath === parentPath || (parentPath === '' ? childPath !== '' : childPath.startsWith(parentPath + ','));
}

export function close(a, b, tol = 2n) {
  return a >= b ? a - b <= tol : b - a <= tol;
}

const M64 = (1n << 64n) - 1n;
const RC = [
  1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n,
  0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x8an, 0x88n, 0x80008009n, 0x8000000an,
  0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n,
];
const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const PI = [0, 10, 20, 5, 15, 16, 1, 11, 21, 6, 7, 17, 2, 12, 22, 23, 8, 18, 3, 13, 14, 24, 9, 19, 4];

export function keccakHex(hex) {
  const raw = hex.startsWith('0x') ? hex.slice(2) : hex;
  const len = raw.length >> 1;
  const pad = ((136 - ((len + 1) % 136)) % 136) + 1;
  const bytes = new Uint8Array(len + pad);
  for (let i = 0; i < len; i++) bytes[i] = parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  bytes[len] ^= 0x01;
  bytes[bytes.length - 1] ^= 0x80;
  const st = new Array(25).fill(0n);
  const B = new Array(25);
  for (let off = 0; off < bytes.length; off += 136) {
    for (let i = 0; i < 17; i++) {
      let w = 0n;
      for (let j = 0; j < 8; j++) w |= BigInt(bytes[off + i * 8 + j]) << BigInt(8 * j);
      st[i] ^= w;
    }
    for (let r = 0; r < 24; r++) {
      const C = [
        st[0] ^ st[5] ^ st[10] ^ st[15] ^ st[20],
        st[1] ^ st[6] ^ st[11] ^ st[16] ^ st[21],
        st[2] ^ st[7] ^ st[12] ^ st[17] ^ st[22],
        st[3] ^ st[8] ^ st[13] ^ st[18] ^ st[23],
        st[4] ^ st[9] ^ st[14] ^ st[19] ^ st[24],
      ];
      for (let x = 0; x < 5; x++) {
        const d = C[(x + 4) % 5] ^ (((C[(x + 1) % 5] << 1n) | (C[(x + 1) % 5] >> 63n)) & M64);
        for (let y = 0; y < 25; y += 5) st[x + y] ^= d;
      }
      for (let i = 0; i < 25; i++) {
        const s = ROT[i];
        const v = st[i];
        B[PI[i]] = s ? (((v << BigInt(s)) | (v >> BigInt(64 - s))) & M64) : v;
      }
      for (let y = 0; y < 25; y += 5) {
        for (let x = 0; x < 5; x++) {
          st[y + x] = B[y + x] ^ ((~B[y + (x + 1) % 5] & M64) & B[y + (x + 2) % 5]);
        }
      }
      st[0] ^= RC[r];
    }
  }
  let out = '0x';
  for (let i = 0; i < 4; i++) {
    const w = st[i];
    for (let j = 0; j < 8; j++) out += Number((w >> BigInt(8 * j)) & 0xffn).toString(16).padStart(2, '0');
  }
  return out;
}
