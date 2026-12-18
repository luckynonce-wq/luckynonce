/**
 * Pure-JS Bitcoin transaction decoder & scriptPubKey-to-address encoder.
 * Supports legacy and BIP141 SegWit transactions as well as P2PKH, P2SH,
 * P2WPKH, P2WSH, P2TR, and OP_RETURN outputs.
 */
import { NETWORKS } from '../../shared/address.js';
import { sha256d, internalToHex } from './bytes.js';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const ZERO_TXID = '0'.repeat(64);

function base58CheckEncode(versionByte, payloadBytes) {
  const payload = Buffer.concat([Buffer.from([versionByte]), Buffer.from(payloadBytes)]);
  const checksum = sha256d(payload).subarray(0, 4);
  const full = Buffer.concat([payload, checksum]);
  let num = BigInt('0x' + full.toString('hex'));
  let out = '';
  while (num > 0n) {
    out = B58[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of full) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return out;
}

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function convertBits(data, from, to, pad) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad && bits > 0) out.push((acc << (to - bits)) & maxv);
  return out;
}

function bech32Encode(hrp, version, programBytes) {
  const specConst = version === 0 ? BECH32_CONST : BECH32M_CONST;
  const data = [version, ...convertBits(programBytes, 8, 5, true)];
  const values = [...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0];
  const mod = polymod(values) ^ specConst;
  const chk = [];
  for (let i = 0; i < 6; i++) chk.push((mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...chk].map((v) => B32[v]).join('')}`;
}

function decodeOpReturnLabel(buf) {
  const len = buf.length;
  let payload = Buffer.alloc(0);
  if (len >= 2) {
    const op = buf[1];
    if (op >= 1 && op <= 75 && 2 + op <= len) {
      payload = buf.subarray(2, 2 + op);
    } else if (op === 0x4c && len >= 3 && 3 + buf[2] <= len) {
      payload = buf.subarray(3, 3 + buf[2]);
    } else if (op === 0x4d && len >= 4) {
      const n = buf.readUInt16LE(2);
      if (4 + n <= len) payload = buf.subarray(4, 4 + n);
    } else {
      payload = buf.subarray(1);
    }
  }
  const ascii = payload.toString('utf8');
  if (/^[\x20-\x7e]{2,}$/.test(ascii)) {
    return `OP_RETURN "${ascii.slice(0, 40)}"`;
  }
  return `OP_RETURN (${Math.max(0, len - 1)}B)`;
}

/**
 * Encode a scriptPubKey into a standard Bitcoin address or descriptive label.
 */
export function encodeScriptPubKey(scriptPubKey, network = 'mainnet') {
  const net = NETWORKS[network] || NETWORKS.mainnet;
  const buf = Buffer.isBuffer(scriptPubKey) ? scriptPubKey : Buffer.from(scriptPubKey || []);
  const len = buf.length;

  // P2PKH: OP_DUP OP_HASH160 <20> OP_EQUALVERIFY OP_CHECKSIG
  if (len === 25 && buf[0] === 0x76 && buf[1] === 0xa9 && buf[2] === 0x14 && buf[23] === 0x88 && buf[24] === 0xac) {
    return { address: base58CheckEncode(net.p2pkh, buf.subarray(3, 23)), type: 'p2pkh', label: null };
  }
  // P2SH: OP_HASH160 <20> OP_EQUAL
  if (len === 23 && buf[0] === 0xa9 && buf[1] === 0x14 && buf[22] === 0x87) {
    return { address: base58CheckEncode(net.p2sh, buf.subarray(2, 22)), type: 'p2sh', label: null };
  }
  // P2WPKH: OP_0 <20>
  if (len === 22 && buf[0] === 0x00 && buf[1] === 0x14) {
    return { address: bech32Encode(net.hrp, 0, buf.subarray(2, 22)), type: 'p2wpkh', label: null };
  }
  // P2WSH: OP_0 <32>
  if (len === 34 && buf[0] === 0x00 && buf[1] === 0x20) {
    return { address: bech32Encode(net.hrp, 0, buf.subarray(2, 34)), type: 'p2wsh', label: null };
  }
  // P2TR: OP_1 <32>
  if (len === 34 && buf[0] === 0x51 && buf[1] === 0x20) {
    return { address: bech32Encode(net.hrp, 1, buf.subarray(2, 34)), type: 'p2tr', label: null };
  }
  // OP_RETURN
  if (len >= 1 && buf[0] === 0x6a) {
    return { address: null, type: 'op_return', label: decodeOpReturnLabel(buf) };
  }
  return { address: null, type: 'nonstandard', label: 'Script' };
}

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  readU8() {
    if (this.pos + 1 > this.buf.length) throw new Error('Unexpected EOF reading u8');
    return this.buf[this.pos++];
  }
  readU16LE() {
    if (this.pos + 2 > this.buf.length) throw new Error('Unexpected EOF reading u16');
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }
  readU32LE() {
    if (this.pos + 4 > this.buf.length) throw new Error('Unexpected EOF reading u32');
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  readI32LE() {
    if (this.pos + 4 > this.buf.length) throw new Error('Unexpected EOF reading i32');
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  readU64LE() {
    if (this.pos + 8 > this.buf.length) throw new Error('Unexpected EOF reading u64');
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }
  readVarInt() {
    const first = this.readU8();
    if (first < 0xfd) return first;
    if (first === 0xfd) return this.readU16LE();
    if (first === 0xfe) return this.readU32LE();
    const big = this.readU64LE();
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('VarInt overflow');
    return Number(big);
  }
  readSlice(len) {
    if (len < 0 || this.pos + len > this.buf.length) throw new Error('Unexpected EOF reading slice');
    const s = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return s;
  }
  skip(len) {
    if (len < 0 || this.pos + len > this.buf.length) throw new Error('Unexpected EOF skipping bytes');
    this.pos += len;
  }
}

/**
 * Decode a raw legacy or SegWit transaction from hex or Buffer.
 */
export function decodeRawTransaction(hexOrBuf, network = 'mainnet') {
  const buf = typeof hexOrBuf === 'string'
    ? Buffer.from(hexOrBuf.trim(), 'hex')
    : Buffer.from(hexOrBuf || []);
  const r = new Reader(buf);

  const version = r.readI32LE();
  let segwit = false;
  if (r.pos + 2 <= buf.length && buf[r.pos] === 0x00 && buf[r.pos + 1] === 0x01) {
    segwit = true;
    r.skip(2);
  }

  const vinCount = r.readVarInt();
  const vin = [];
  for (let i = 0; i < vinCount; i++) {
    const prevTxid = internalToHex(r.readSlice(32));
    const vout = r.readU32LE();
    const scriptLen = r.readVarInt();
    r.skip(scriptLen);
    r.skip(4); // sequence
    vin.push({
      prevTxid,
      vout,
      coinbase: prevTxid === ZERO_TXID && vout === 0xffffffff,
    });
  }

  const voutCount = r.readVarInt();
  const vout = [];
  let totalOutSats = 0n;
  for (let n = 0; n < voutCount; n++) {
    const valueBig = r.readU64LE();
    totalOutSats += valueBig;
    const spkLen = r.readVarInt();
    const spk = r.readSlice(spkLen);
    const decoded = encodeScriptPubKey(spk, network);
    vout.push({
      n,
      valueSats: valueBig.toString(),
      address: decoded.address,
      type: decoded.type,
      label: decoded.label,
    });
  }

  if (segwit) {
    for (let i = 0; i < vinCount; i++) {
      const itemCount = r.readVarInt();
      for (let j = 0; j < itemCount; j++) {
        const itemLen = r.readVarInt();
        r.skip(itemLen);
      }
    }
  }

  const locktime = r.pos + 4 <= buf.length ? r.readU32LE() : 0;

  return {
    version,
    segwit,
    vin,
    vout,
    locktime,
    totalOutSats: totalOutSats.toString(),
  };
}
