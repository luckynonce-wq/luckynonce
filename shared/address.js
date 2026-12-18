// SPDX-License-Identifier: MIT
/**
 * Bitcoin address validation + scriptPubKey derivation (isomorphic: Node and
 * browser). Supports exactly the output types that are safe to pay to:
 *
 *   P2PKH  (1... / m,n...)           P2SH (3... / 2...)
 *   P2WPKH / P2WSH (bc1q... / tb1q... / bcrt1q...)   - witness v0, bech32
 *   P2TR   (bc1p... / tb1p... / bcrt1p...)           - witness v1 (32 bytes), bech32m
 *
 * Witness versions 2-16 and non-32-byte v1 programs are REJECTED on purpose:
 * today they are anyone-can-spend, so paying a coinbase output to them would
 * hand the reward to whoever grabs it first.
 */
import { sha256d } from './sha256.js';

export const NETWORKS = {
  mainnet: { name: 'mainnet', p2pkh: 0x00, p2sh: 0x05, hrp: 'bc' },
  testnet: { name: 'testnet', p2pkh: 0x6f, p2sh: 0xc4, hrp: 'tb' },
  testnet4: { name: 'testnet4', p2pkh: 0x6f, p2sh: 0xc4, hrp: 'tb' },
  signet: { name: 'signet', p2pkh: 0x6f, p2sh: 0xc4, hrp: 'tb' },
  regtest: { name: 'regtest', p2pkh: 0x6f, p2sh: 0xc4, hrp: 'bcrt' },
};

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

export class AddressError extends Error {}

function base58Decode(str) {
  const bytes = []; // little-endian big integer
  for (const ch of str) {
    const v = B58.indexOf(ch);
    if (v < 0) throw new AddressError(`Invalid base58 character "${ch}"`);
    let carry = v;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  // each leading '1' encodes one leading zero byte
  for (const ch of str) { if (ch === '1') bytes.push(0); else break; }
  return Uint8Array.from(bytes.reverse());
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

function bech32Decode(addr) {
  if (addr.length > 90) throw new AddressError('Bech32 address too long');
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) throw new AddressError('Mixed-case bech32 address');
  const s = addr.toLowerCase();
  const pos = s.lastIndexOf('1');
  if (pos < 1 || pos + 7 > s.length) throw new AddressError('Malformed bech32 address');
  const hrp = s.slice(0, pos);
  const data = [];
  for (const c of s.slice(pos + 1)) {
    const v = B32.indexOf(c);
    if (v < 0) throw new AddressError(`Invalid bech32 character "${c}"`);
    data.push(v);
  }
  const check = polymod([...hrpExpand(hrp), ...data]);
  let encoding;
  if (check === BECH32_CONST) encoding = 'bech32';
  else if (check === BECH32M_CONST) encoding = 'bech32m';
  else throw new AddressError('Bad bech32 checksum');
  return { hrp, data: data.slice(0, -6), encoding };
}

function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0;
  const out = [];
  const maxv = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits > 0) out.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) throw new AddressError('Invalid bech32 padding');
  return out;
}

const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * Decode `address` for `network` ('mainnet' | 'testnet' | 'testnet4' | 'signet' | 'regtest').
 * Returns { address, type, scriptPubKey (Uint8Array), scriptPubKeyHex }.
 * Throws AddressError when invalid / wrong network / unsafe type.
 */
export function decodeAddress(address, network = 'mainnet') {
  const net = NETWORKS[network];
  if (!net) throw new AddressError(`Unknown network ${network}`);
  if (typeof address !== 'string') throw new AddressError('Address must be a string');
  const addr = address.trim();
  if (!addr) throw new AddressError('Address is empty');

  // ---- Segwit (bech32 / bech32m) ----
  const lower = addr.toLowerCase();
  if (lower.startsWith(net.hrp + '1')) {
    const { hrp, data, encoding } = bech32Decode(addr);
    if (hrp !== net.hrp) throw new AddressError(`Address is not for ${network}`);
    if (data.length < 1) throw new AddressError('Empty witness program');
    const version = data[0];
    const program = convertBits(data.slice(1), 5, 8, false);
    if (program.length < 2 || program.length > 40) throw new AddressError('Bad witness program length');
    if (version === 0) {
      if (encoding !== 'bech32') throw new AddressError('Witness v0 must use bech32');
      if (program.length !== 20 && program.length !== 32) throw new AddressError('Bad v0 witness program length');
    } else if (version === 1) {
      if (encoding !== 'bech32m') throw new AddressError('Witness v1 must use bech32m');
      if (program.length !== 32) throw new AddressError('Taproot program must be 32 bytes');
    } else {
      throw new AddressError(`Witness version ${version} is not supported (unsafe to pay)`);
    }
    const spk = new Uint8Array(2 + program.length);
    spk[0] = version === 0 ? 0x00 : 0x50 + version;
    spk[1] = program.length;
    spk.set(program, 2);
    const type = version === 1 ? 'p2tr' : program.length === 20 ? 'p2wpkh' : 'p2wsh';
    return { address: addr, type, scriptPubKey: spk, scriptPubKeyHex: toHex(spk) };
  }

  // Catch bech32 addresses for the wrong network with a helpful message
  for (const other of Object.values(NETWORKS)) {
    if (other.hrp !== net.hrp && lower.startsWith(other.hrp + '1')) {
      throw new AddressError(`That looks like a ${other.name === 'testnet' ? 'testnet/signet' : other.name} address; this room runs on ${network}`);
    }
  }

  // ---- Base58Check (P2PKH / P2SH) ----
  if (addr.length < 26 || addr.length > 35) throw new AddressError('Unrecognized address format');
  const raw = base58Decode(addr);
  if (raw.length !== 25) throw new AddressError('Bad base58 address length');
  const payload = raw.slice(0, 21);
  const checksum = sha256d(payload).slice(0, 4);
  for (let i = 0; i < 4; i++) if (checksum[i] !== raw[21 + i]) throw new AddressError('Bad address checksum');
  const version = payload[0];
  const hash = payload.slice(1);
  if (version === net.p2pkh) {
    const spk = new Uint8Array([0x76, 0xa9, 0x14, ...hash, 0x88, 0xac]);
    return { address: addr, type: 'p2pkh', scriptPubKey: spk, scriptPubKeyHex: toHex(spk) };
  }
  if (version === net.p2sh) {
    const spk = new Uint8Array([0xa9, 0x14, ...hash, 0x87]);
    return { address: addr, type: 'p2sh', scriptPubKey: spk, scriptPubKeyHex: toHex(spk) };
  }
  throw new AddressError(`Address is not for ${network}`);
}

/** Boolean convenience wrapper. */
export function isValidAddress(address, network) {
  try { decodeAddress(address, network); return true; } catch { return false; }
}

/** Example address prefixes per network, for UI hints. */
export function addressHints(network) {
  const n = NETWORKS[network] || NETWORKS.mainnet;
  if (n.name === 'mainnet') return ['1…', '3…', 'bc1q…', 'bc1p…'];
  return ['m… / n…', '2…', `${n.hrp}1q…`, `${n.hrp}1p…`];
}
