// SPDX-License-Identifier: MIT
/**
 * Tiny bitcoind JSON-RPC client (uses global fetch, Node >= 18).
 * Auth: rpcuser/rpcpassword, or the .cookie file bitcoind writes.
 */
import { readFileSync } from 'node:fs';

export class RpcError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export function createRpcClient({ url, user, password, cookieFile, timeoutMs = 15000, network = 'regtest' }) {
  let id = 0;
  const rules = network === 'signet' ? ['segwit', 'signet'] : ['segwit'];

  function authHeader() {
    let creds = user || password ? `${user}:${password}` : '';
    if (!creds && cookieFile) creds = readFileSync(cookieFile, 'utf8').trim(); // re-read: rotates on restart
    return creds ? { Authorization: 'Basic ' + Buffer.from(creds).toString('base64') } : {};
  }

  async function call(method, params = []) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader() },
      body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch {
      throw new RpcError(`RPC ${method} HTTP ${res.status}: ${text.slice(0, 200) || res.statusText}`, res.status);
    }
    if (body.error) throw new RpcError(`RPC ${method}: ${body.error.message}`, body.error.code);
    return body.result;
  }

  return {
    call,
    getBestBlockHash: () => call('getbestblockhash'),
    getBlockHeader: (hash) => call('getblockheader', [hash, true]),
    getBlockchainInfo: () => call('getblockchaininfo'),
    // SegWit rule is mandatory for GBT on modern Core; Signet also requires 'signet'.
    getBlockTemplate: () => call('getblocktemplate', [{ rules }]),
    getTxOut: (txid, vout, includeMempool = false) => call('gettxout', [txid, vout, includeMempool]),
    proposeBlock: (hex) => call('getblocktemplate', [{ mode: 'proposal', data: hex, rules }]),
    submitBlock: (hex) => call('submitblock', [hex]),
  };
}
