// SPDX-License-Identifier: MIT
/**
 * Zero-dependency pure-JS BIP-340 Schnorr signatures on secp256k1,
 * plus NIP-19 Bech32 (`npub` / `nsec`) encoding and NIP-01 event signing.
 *
 * Uses only `node:crypto` and native `BigInt`.
 */
import { createHash, randomBytes } from 'node:crypto';

export const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
export const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
export const G = {
  x: 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n,
  y: 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n,
};

const HEX_RE = /^[0-9a-f]+$/i;
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function mod(a, m = P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base, exp, m = P) {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    e >>= 1n;
    b = (b * b) % m;
  }
  return result;
}

function modInv(a, m = P) {
  const x = mod(a, m);
  if (x === 0n) throw new Error('Division by zero in modular inverse');
  let t = 0n;
  let newT = 1n;
  let r = m;
  let newR = x;
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) throw new Error('Element is not invertible');
  return t < 0n ? t + m : t;
}

function hasEvenY(pt) {
  return pt !== null && (pt.y & 1n) === 0n;
}

function pointAdd(p1, p2) {
  if (p1 === null) return p2;
  if (p2 === null) return p1;
  if (p1.x === p2.x) {
    if (p1.y !== p2.y || p1.y === 0n) return null;
    const lam = mod(3n * p1.x * p1.x * modInv(2n * p1.y));
    const x3 = mod(lam * lam - 2n * p1.x);
    const y3 = mod(lam * (p1.x - x3) - p1.y);
    return { x: x3, y: y3 };
  }
  const lam = mod((p2.y - p1.y) * modInv(p2.x - p1.x));
  const x3 = mod(lam * lam - p1.x - p2.x);
  const y3 = mod(lam * (p1.x - x3) - p1.y);
  return { x: x3, y: y3 };
}

function pointMul(k, pt = G) {
  let scalar = mod(k, N);
  let r = null;
  let addend = pt;
  while (scalar > 0n) {
    if (scalar & 1n) r = pointAdd(r, addend);
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  return r;
}

function liftX(x) {
  if (x < 0n || x >= P) return null;
  const c = mod(modPow(x, 3n, P) + 7n, P);
  const y = modPow(c, (P + 1n) >> 2n, P);
  if (mod(y * y, P) !== c) return null;
  return { x, y: (y & 1n) === 0n ? y : P - y };
}

function bytesFromBigInt(num, len = 32) {
  const hex = num.toString(16).padStart(len * 2, '0');
  if (hex.length > len * 2) throw new Error('BigInt overflow');
  return Buffer.from(hex, 'hex');
}

function bigIntFromBytes(buf) {
  if (!buf || buf.length === 0) return 0n;
  return BigInt('0x' + Buffer.from(buf).toString('hex'));
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest();
}

export function taggedHash(tag, ...buffers) {
  const tagDigest = sha256(Buffer.from(tag, 'utf8'));
  const h = createHash('sha256');
  h.update(tagDigest);
  h.update(tagDigest);
  for (const b of buffers) h.update(b);
  return h.digest();
}

function parseFixedHex(hex, byteLen, label) {
  if (typeof hex !== 'string') throw new Error(`Invalid ${label}`);
  const clean = hex.trim().toLowerCase();
  if (clean.length !== byteLen * 2 || !HEX_RE.test(clean)) {
    throw new Error(`Invalid ${label}: expected ${byteLen * 2} hex chars`);
  }
  return Buffer.from(clean, 'hex');
}

export function generatePrivateKeyHex() {
  for (;;) {
    const buf = randomBytes(32);
    const d = bigIntFromBytes(buf);
    if (d >= 1n && d < N) return buf.toString('hex');
  }
}

export function getPublicKey(privKeyHex) {
  const d0 = bigIntFromBytes(parseFixedHex(privKeyHex, 32, 'private key'));
  if (d0 < 1n || d0 >= N) throw new Error('Private key out of range [1, n-1]');
  const pt = pointMul(d0, G);
  if (!pt) throw new Error('Invalid public key point');
  return bytesFromBigInt(pt.x, 32).toString('hex');
}

export function signSchnorr(msg32Hex, privKeyHex, auxRand32Hex) {
  const msg = parseFixedHex(msg32Hex, 32, 'message');
  const d0 = bigIntFromBytes(parseFixedHex(privKeyHex, 32, 'private key'));
  if (d0 < 1n || d0 >= N) throw new Error('Private key out of range [1, n-1]');
  const aux = auxRand32Hex !== undefined
    ? parseFixedHex(auxRand32Hex, 32, 'aux_rand')
    : randomBytes(32);

  const pt = pointMul(d0, G);
  if (!pt) throw new Error('Invalid public key point');
  const d = hasEvenY(pt) ? d0 : N - d0;
  const px = bytesFromBigInt(pt.x, 32);

  const dBytes = bytesFromBigInt(d, 32);
  const auxHash = taggedHash('BIP0340/aux', aux);
  const t = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) t[i] = dBytes[i] ^ auxHash[i];

  const rand = taggedHash('BIP0340/nonce', t, px, msg);
  const k0 = mod(bigIntFromBytes(rand), N);
  if (k0 === 0n) throw new Error('Nonce generation produced zero');

  const R = pointMul(k0, G);
  if (!R) throw new Error('Invalid nonce point');
  const k = hasEvenY(R) ? k0 : N - k0;
  const rx = bytesFromBigInt(R.x, 32);

  const eHash = taggedHash('BIP0340/challenge', rx, px, msg);
  const e = mod(bigIntFromBytes(eHash), N);
  const s = mod(k + e * d, N);
  const sig = Buffer.concat([rx, bytesFromBigInt(s, 32)]);

  if (!verifySchnorr(sig.toString('hex'), msg.toString('hex'), px.toString('hex'))) {
    throw new Error('Generated BIP-340 signature failed self-verification');
  }
  return sig.toString('hex');
}

export function verifySchnorr(sig64Hex, msg32Hex, pubKeyHex) {
  let sig;
  let msg;
  let pk;
  try {
    sig = parseFixedHex(sig64Hex, 64, 'signature');
    msg = parseFixedHex(msg32Hex, 32, 'message');
    pk = parseFixedHex(pubKeyHex, 32, 'public key');
  } catch {
    return false;
  }

  const pt = liftX(bigIntFromBytes(pk));
  if (!pt) return false;

  const r = bigIntFromBytes(sig.subarray(0, 32));
  const s = bigIntFromBytes(sig.subarray(32, 64));
  if (r >= P || s >= N) return false;

  const eHash = taggedHash('BIP0340/challenge', sig.subarray(0, 32), pk, msg);
  const e = mod(bigIntFromBytes(eHash), N);

  const sG = pointMul(s, G);
  const negEP = pointMul(mod(N - e, N), pt);
  const R = pointAdd(sG, negEP);
  if (!R || !hasEvenY(R) || R.x !== r) return false;
  return true;
}

// ---------------------------------------------------------------- NIP-19 Bech32 (NOT Bech32m)

function bech32Polymod(values) {
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((b >> i) & 1) chk ^= BECH32_GEN[i];
    }
  }
  return chk;
}

function bech32HrpExpand(hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits(data, fromBits, toBits, pad) {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << toBits) - 1;
  const ret = [];
  for (const value of data) {
    if (value < 0 || (value >> fromBits) !== 0) return null;
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return null;
  }
  return ret;
}

function bech32Encode(hrp, bytes) {
  const words = convertBits(bytes, 8, 5, true);
  if (!words) throw new Error('Bech32 bit conversion failed');
  const polymod = bech32Polymod([...bech32HrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((polymod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((v) => BECH32_CHARSET[v]).join('')}`;
}

export function hexToNpub(pubKeyHex) {
  return bech32Encode('npub', parseFixedHex(pubKeyHex, 32, 'public key'));
}

export function hexToNsec(privKeyHex) {
  return bech32Encode('nsec', parseFixedHex(privKeyHex, 32, 'private key'));
}

export function decodeBech32Key(bech32Str) {
  if (typeof bech32Str !== 'string') return null;
  const str = bech32Str.trim();
  const hasLower = /[a-z]/.test(str);
  const hasUpper = /[A-Z]/.test(str);
  if (hasLower && hasUpper) return null;
  const lower = str.toLowerCase();
  const pos = lower.lastIndexOf('1');
  if (pos < 1 || pos + 7 > lower.length) return null;
  const hrp = lower.slice(0, pos);
  const data = [];
  for (let i = pos + 1; i < lower.length; i++) {
    const idx = BECH32_CHARSET.indexOf(lower[i]);
    if (idx === -1) return null;
    data.push(idx);
  }
  if (bech32Polymod([...bech32HrpExpand(hrp), ...data]) !== 1) return null;
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  if (!bytes || bytes.length !== 32) return null;
  return { hrp, hex: Buffer.from(bytes).toString('hex') };
}

export function normalizePrivateKeyHex(input) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    const hex = trimmed.toLowerCase();
    const d = bigIntFromBytes(Buffer.from(hex, 'hex'));
    return (d >= 1n && d < N) ? hex : '';
  }
  if (trimmed.toLowerCase().startsWith('nsec1')) {
    const decoded = decodeBech32Key(trimmed);
    if (!decoded || decoded.hrp !== 'nsec') return '';
    const d = bigIntFromBytes(Buffer.from(decoded.hex, 'hex'));
    return (d >= 1n && d < N) ? decoded.hex : '';
  }
  return '';
}

// ---------------------------------------------------------------- NIP-01 Events

export function computeEventId({ pubkey, created_at, kind, tags, content }) {
  const serialized = JSON.stringify([0, pubkey, created_at, kind, tags, content]);
  return sha256(Buffer.from(serialized, 'utf8')).toString('hex');
}

export function signNostrEvent({
  privKeyHex,
  kind = 1,
  content = '',
  tags = [],
  createdAt = Math.floor(Date.now() / 1000),
  auxRandHex,
}) {
  const keyHex = normalizePrivateKeyHex(privKeyHex);
  if (!keyHex) throw new Error('Invalid Nostr private key');
  const pubkey = getPublicKey(keyHex);
  const event = {
    pubkey,
    created_at: Math.floor(createdAt),
    kind,
    tags,
    content,
  };
  const id = computeEventId(event);
  const sig = signSchnorr(id, keyHex, auxRandHex);
  return { id, ...event, sig };
}
