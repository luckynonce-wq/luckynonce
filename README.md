# LuckyNonce

**LuckyNonce** (`LUCKY_NONCE`) is a non-custodial, zero-auth, crowd-sourced Bitcoin mining room MVP (MIT licensed). Participants join a 10-minute round using only their self-custody Bitcoin payout address, hash candidate block headers in browser Web Workers or external Stratum v1 miners/ASICs, and split 100% of any mined block reward directly on-chain inside the block's coinbase transaction.

## Core Rules & Features

- **Zero Custody & Zero Auth:** No accounts, logins, passwords, emails, or off-chain balances. Payout addresses are validated cryptographically on paste and submit (checking Base58Check, Bech32, Bech32m checksums and network rules).
- **Dynamic `1 / N` On-Chain Split (0% Site Fee):** Up to **15 participants** per room (`ROOM_CAPACITY` configurable `5..25`, default `15`). 100% of `coinbasevalue` (`subsidy + fees`) splits equally among the `N` participants (with any `< N` satoshis of integer remainder distributed +1 sat each in join order). Overflow opens Room #2, #3, etc. automatically.
- **Locked Round Membership & 10-Minute Rounds:** Waiting rooms lock concurrently at `00:00` into `600`-second (`ROUND_SECONDS`) rounds against live `getblocktemplate` data. New network blocks or winning submissions (`submitblock`) immediately refresh the template for the locked room. Coinbase rewards mature after **100 confirmations** (~16–17 hours on mainnet).
- **Built-In Stratum v1 Server (Desktop Miners & ASICs):** Listens on TCP port `3333` (`STRATUM_PORT`) using built-in `node:net`, supporting **Bitaxe, NerdAxe, Antminer, WhatsMiner, Avalon, Braiins OS, CGMiner, and `cpuminer`** with **BIP-310 AsicBoost** version-rolling, **VarDiff**, automatic room join/rejoin, verified hashrate, and green ASIC room squares.
- **Live Block Header, Transactions Inspector & Open-Source Drawer:** Visualizes every byte of the 80-byte block header, provides a collapsible **Block Transactions** inspector decoding real mempool `FROM → TO` addresses and `OP_RETURN` payloads, includes a 16-step interactive Tour, streams 1-second BTC/USD spot price over SSE, and exposes all MIT-licensed client source code + `/LICENSE` in a pull-out drawer with local SHA-256 verification.
- **Persistent Leaderboards & Block History:** Tracks **Live Group Hashrates**, **Live Individual Hashrates**, **Top-10 Closest Hashes**, and **Blocks Found** (height, hash, finder address, BTC earned, split), persisted atomically per network to `data/state-<network>.json` (`STATE_FILE`).
- **Progressive Web App (Android & iOS):** Includes Web App Manifest (`/manifest.webmanifest`), PNG standard + maskable + Apple Touch icons, safe-area inset support, and a network-first Service Worker (`/sw.js`) that never intercepts `/api/*` mining or SSE endpoints. *(Standalone PWA install activates over HTTPS or `localhost`.)*
- **Cool Mode & Reality Check:** Browser hashing defaults to **Cool Mode** (`1` thread, `25%` duty cycle) and runs continuously across active and background tabs until **STOP MINING** is clicked or the tab is closed. On mainnet, browser hashing (`~1–10 MH/s`) is minuscule compared to ASICs and block wins are statistically rare.

---

## Quickstart (Mock Mode)

Requires **Node.js >= 20** (zero npm runtime dependencies).

```bash
npm run mock
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080). Mock mode simulates a regtest node (`MOCK_BITS=1e7fffff` by default so browser Cool Mode visibly finds blocks every couple seconds).

---

## Running Against `bitcoind`

Copy `.env.example` to `.env` and adjust for your network:

```bash
cp .env.example .env
```

### 1. Regtest (local testing)

Start `bitcoind` in regtest mode with RPC enabled:

```bash
bitcoind -regtest -server -rpcuser=ln -rpcpassword=ln -fallbackfee=0.0002
```

In `.env`:

```env
BITCOIN_NETWORK=regtest
BITCOIN_RPC_MOCK=false
BITCOIN_RPC_URL=http://127.0.0.1:18443
BITCOIN_RPC_USER=ln
BITCOIN_RPC_PASSWORD=ln
```

Then run `npm start`.

### 2. Signet

Start `bitcoind -signet -server` (either using `.cookie` auth via `BITCOIN_RPC_COOKIE_FILE` or `rpcuser`/`rpcpassword`), set `BITCOIN_NETWORK=signet` and `BITCOIN_RPC_URL=http://127.0.0.1:38332`.

### 3. Testing Live on Mainnet (Local)

Mainnet is guarded by `ALLOW_MAINNET=true`:

1. **Run a pruned local `bitcoind` node**:

   ```bash
   bitcoind -prune=550 -server=1 -blockmaxweight=3990000 -dbcache=2048
   ```

2. **Configure `.env`**:

   ```env
   BITCOIN_NETWORK=mainnet
   ALLOW_MAINNET=true
   BITCOIN_RPC_MOCK=false
   BITCOIN_RPC_URL=http://127.0.0.1:8332
   BITCOIN_RPC_COOKIE_FILE=/Users/<you>/Library/Application Support/Bitcoin/.cookie
   ```

3. **Run the live consensus preflight** (pulls a real mainnet block template, builds a 15-output shared coinbase block with 0% fee, and verifies it against `bitcoind` via BIP23 `mode: "proposal"`):

   ```bash
   npm run verify-node
   ```

4. **Start LuckyNonce**: `npm start`

---

## Connecting a Desktop Miner or ASIC (Stratum v1)

Point any Stratum v1 miner or hardware ASIC to port `3333`:

- **URL:** `stratum+tcp://<host>:3333` (in Bitaxe AxeOS Settings: Host `<host>`, Port `3333`)
- **User / Worker:** `<your-btc-address>` (or `<your-btc-address>.rig1`)
- **Password:** `x`

Example with `cpuminer`:

```bash
cpuminer -a sha256d -o stratum+tcp://127.0.0.1:3333 -u <your-btc-address>.pc1 -p x
```

---

## Deploying to Google Cloud (Compute Engine)

The repository includes [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml), [Caddyfile](Caddyfile) (automatic Let's Encrypt HTTPS for web & PWA install + unbuffered SSE), and [deploy/](deploy/) configs for pruned Mainnet `bitcoind`:

1. **Provision a GCE VM** (e.g. Debian/Ubuntu, `e2-standard-2` with 30 GB+ SSD) and allow firewall ingress on:
   - `TCP 80` & `TCP 443` (HTTPS web app & PWA via Caddy)
   - `TCP 3333` (Stratum v1 for external ASICs & desktop miners)
2. **Install Bitcoin Core + Docker**, configure `/etc/bitcoin/bitcoin.conf` from `deploy/bitcoin.conf.example` (generate `rpcauth` credentials), and enable `deploy/bitcoind.service` via `systemd` until `bitcoind` finishes syncing.
3. **Configure `.env`** in the cloned repo:

   ```env
   DOMAIN=luckynonce.com
   BITCOIN_NETWORK=mainnet
   ALLOW_MAINNET=true
   BITCOIN_RPC_MOCK=false
   BITCOIN_RPC_URL=http://host.docker.internal:8332
   BITCOIN_RPC_USER=luckynonce
   BITCOIN_RPC_PASSWORD=<your-rpc-password>
   STRATUM_ENABLED=true
   STRATUM_PORT=3333
   STRATUM_PUBLIC_HOST=luckynonce.com
   STRATUM_START_DIFF=1024
   TRUST_PROXY=true
   ```

4. **Verify node consensus & launch**:

   ```bash
   # Verify once host bitcoind reaches 100% sync (temporarily pointing URL at 127.0.0.1:8332)
   npm run verify-node
   docker compose up -d --build
   ```

---

## Architecture

```text
LICENSE               MIT License
Dockerfile            Zero-dependency Node 22 Alpine image (ports 8080, 3333)
docker-compose.yml    LuckyNonce app + Caddy auto-TLS reverse proxy
Caddyfile             Automatic HTTPS + unbuffered SSE proxy
deploy/               Pruned bitcoind config example & systemd service unit
scripts/
  verify-node.js      Live getblocktemplate + BIP23 mode="proposal" preflight
  generate-icons.js   Zero-dependency RGBA PNG icon generator (180/192/512 + maskable)
shared/
  sha256.js           Pure-JS SHA-256 + midstate compression (browser & Node)
  address.js          P2PKH, P2SH, P2WPKH, P2WSH, P2TR validation & scriptPubKey
src/
  config.js           Environment & .env loader with network safety checks
  rpc.js              Lightweight bitcoind JSON-RPC client (Basic or .cookie auth)
  mockRpc.js          In-process regtest mock RPC for local UI dev & unit tests
  persistence.js      Atomic JSON-file persistence (leaderboard & blocks found)
  priceFeed.js        Coinbase Exchange WebSocket + REST fallback BTC/USD feed
  roomManager.js      Multi-room lobby/round lifecycle, leaderboards & tx inspector
  stratum.js          Built-in Stratum v1 TCP server (AsicBoost + VarDiff)
  server.js           HTTP static server, REST API, SSE stream & Stratum boot
  bitcoin/
    bytes.js          Buffer, varint, little-endian & sha256d helpers
    split.js          1/N satoshi splitting (0% site fee) + dust limit check
    coinbase.js       BIP34 height, extranonce scriptSig, BIP141 witness commitment
    merkle.js         Bitcoin Merkle root & O(log n) coinbase branch folding
    header.js         80-byte block header, compact bits/target, difficulty math
    block.js          Full block hex serialization for submitblock
    job.js            Template job binding, browser prefixes & Stratum validation
    tx.js             Pure-JS transaction decoder & scriptPubKey-to-address encoder
public/
  index.html          Single-page UI & PWA meta/manifests
  manifest.webmanifest Web App Manifest (Android & iOS standalone PWA)
  sw.js               Network-first app-shell Service Worker (bypasses /api/*)
  css/style.css       Responsive stark wireframe theme + safe-area insets
  icons/              Generated standard, maskable, and Apple Touch PNG icons
  js/
    app.js            SSE client, paste validation, leaderboards, tx & ASIC UI
    miner.js          Web Worker pool coordinator, work fetching & deduped submit
    worker.js         Midstate double-SHA-256 loop with adaptive duty-cycle throttle
    format.js         BTC, USD, hashrate, odds, duration & countdown formatting
    tour.js           16-step soft blue-green interactive block header & site tour
    sourceDrawer.js   Right-edge pull-out open-source inspector + local SHA-256
```

### HTTP, SSE & Stratum Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /api/state` | Current room state, network info, participant list, leaderboards, blocks found & Stratum status |
| `GET /api/events` | Server-Sent Events stream (`state` at 1 Hz with live `btcUsd`, `job`, `block`) |
| `POST /api/join` | Validate BTC address `{ address }` and join waiting room for next round |
| `GET /api/work` | Claim next `(extranonce, nonceStart, nonceCount)` work unit (`204` if not mining) |
| `POST /api/submit` | Verify candidate `{ jobId, extranonce, nonce }` and call `submitblock` if valid |
| `POST /api/progress` | Report session hash count, live rate & best candidate for verified leaderboard |
| `GET /api/transactions` | Decode live Coinbase & mempool transactions (`FROM → TO`) in the candidate block |
| `GET /api/health` | Node connectivity and network status |
| `GET /LICENSE`, `/manifest.webmanifest`, `/sw.js` | MIT License, PWA manifest & Service Worker |
| `stratum+tcp://<host>:3333` | Built-in Stratum v1 TCP endpoint for desktop miners & ASICs |

---

## Tests

Run the unit and HTTP/SSE/Stratum test suite:

```bash
npm test
```

Run the real Bitcoin Core `-regtest` integration test (spawns an isolated `bitcoind`, mines 101 blocks, broadcasts a real mempool tx, mines a room-split block with `shared/sha256.js`, and inspects `getblock` outputs):

```bash
BITCOIND_DIR=/path/to/bitcoin-core/bin node --test test/regtest.integration.js
```
