/**
 * Configuration from environment variables (optionally loaded from ./.env).
 * See .env.example for documentation of every option.
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { NETWORKS } from '../shared/address.js';

function loadDotEnv(path = resolve(process.cwd(), '.env')) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    let val = m[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = val;
  }
}

const DEFAULT_RPC_PORTS = { mainnet: 8332, testnet: 18332, testnet4: 48332, signet: 38332, regtest: 18443 };

const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

export function loadConfig(env = process.env, { dotenv = true } = {}) {
  if (dotenv && env === process.env) loadDotEnv();

  const network = (env.BITCOIN_NETWORK || 'regtest').toLowerCase();
  if (!NETWORKS[network]) throw new Error(`BITCOIN_NETWORK must be one of ${Object.keys(NETWORKS).join(', ')}`);
  if (network === 'mainnet' && !bool(env.ALLOW_MAINNET)) {
    throw new Error('Refusing to run on mainnet without ALLOW_MAINNET=true (real money is at stake).');
  }

  const mock = bool(env.BITCOIN_RPC_MOCK);
  if (mock && network !== 'regtest') throw new Error('BITCOIN_RPC_MOCK only works with BITCOIN_NETWORK=regtest');

  const capacity = int(env.ROOM_CAPACITY, 15);
  if (!(capacity >= 5 && capacity <= 25)) throw new Error('ROOM_CAPACITY must be between 5 and 25');

  const workUnitLog2 = int(env.WORK_UNIT_LOG2, 22);
  if (!(workUnitLog2 >= 16 && workUnitLog2 <= 32)) throw new Error('WORK_UNIT_LOG2 must be 16..32');

  const tag = env.COINBASE_TAG ?? '/LuckyNonce/';
  if (Buffer.byteLength(tag) > 60) throw new Error('COINBASE_TAG must be <= 60 bytes');

  const rawState = env.STATE_FILE?.trim();
  const stateFile = rawState
    ? (/^(none|false|off|0)$/i.test(rawState) ? null : resolve(rawState))
    : (mock ? null : resolve(process.cwd(), 'data', `state-${network}.json`));

  const stratumPort = Math.max(0, int(env.STRATUM_PORT, 3333));
  const stratumEnabled = env.STRATUM_ENABLED !== undefined
    ? bool(env.STRATUM_ENABLED)
    : stratumPort > 0;
  const startDiffNum = Number(env.STRATUM_START_DIFF);

  return {
    host: env.HOST || '127.0.0.1',
    port: int(env.PORT, 8080),
    trustProxy: bool(env.TRUST_PROXY),
    network,
    rpc: {
      mock,
      network,
      url: env.BITCOIN_RPC_URL || `http://127.0.0.1:${DEFAULT_RPC_PORTS[network]}`,
      user: env.BITCOIN_RPC_USER || '',
      password: env.BITCOIN_RPC_PASSWORD || '',
      cookieFile: env.BITCOIN_RPC_COOKIE_FILE || '',
      timeoutMs: int(env.BITCOIN_RPC_TIMEOUT_MS, 15000),
    },
    stratum: {
      enabled: stratumEnabled,
      host: env.STRATUM_HOST || env.HOST || '127.0.0.1',
      port: stratumPort,
      publicHost: env.STRATUM_PUBLIC_HOST?.trim() || '',
      startDiff: Number.isFinite(startDiffNum) && startDiffNum > 0
        ? startDiffNum
        : (network === 'mainnet' ? 1024 : 1),
      maxConnections: Math.max(10, int(env.STRATUM_MAX_CONNECTIONS, 500)),
    },
    roomCapacity: capacity,
    roundSeconds: int(env.ROUND_SECONDS, 600),
    lobbySeconds: int(env.LOBBY_SECONDS, 45),
    blockPollMs: int(env.BLOCK_POLL_MS, 2000),
    templateRefreshSeconds: Math.max(0, int(env.TEMPLATE_REFRESH_SECONDS, 60)),
    maxJoinsPerIpPerRound: int(env.MAX_JOINS_PER_IP_PER_ROUND, 3),
    workUnitSize: 2 ** workUnitLog2,
    coinbaseTag: tag,
    stateFile,
  };
}
