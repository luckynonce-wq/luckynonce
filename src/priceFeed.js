/**
 * Zero-dependency live BTC/USD price feed using Coinbase Exchange WebSocket
 * ticker (with REST spot fallback when WebSocket is disconnected).
 */
const WS_URL = 'wss://ws-feed.exchange.coinbase.com';
const SPOT_URL = 'https://api.coinbase.com/v2/prices/BTC-USD/spot';

export function createPriceFeed({ logger = console } = {}) {
  let price = null;
  let updatedAt = null;
  let ws = null;
  let stopped = false;
  let reconnectTimer = null;
  let pollTimer = null;
  let backoffMs = 2000;

  async function fetchSpot() {
    try {
      const res = await fetch(SPOT_URL, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return;
      const json = await res.json();
      const amount = Number(json?.data?.amount);
      if (Number.isFinite(amount) && amount > 0) {
        price = amount;
        updatedAt = Date.now();
      }
    } catch { /* ignore transient network failures */ }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const wait = backoffMs;
    backoffMs = Math.min(30_000, Math.round(backoffMs * 1.8));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWs();
    }, wait);
    reconnectTimer.unref?.();
  }

  function connectWs() {
    if (stopped || typeof WebSocket !== 'function') return;
    try {
      const sock = new WebSocket(WS_URL);
      ws = sock;
      sock.addEventListener('open', () => {
        if (stopped) { sock.close(); return; }
        backoffMs = 2000;
        sock.send(JSON.stringify({
          type: 'subscribe',
          product_ids: ['BTC-USD'],
          channels: ['ticker'],
        }));
      });
      sock.addEventListener('message', (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          if (msg.type === 'ticker') {
            const next = Number(msg.price);
            if (Number.isFinite(next) && next > 0) {
              price = next;
              updatedAt = Date.now();
            }
          }
        } catch { /* ignore malformed frame */ }
      });
      sock.addEventListener('close', () => {
        if (ws === sock) ws = null;
        scheduleReconnect();
      });
      sock.addEventListener('error', (err) => {
        logger?.warn?.(`[price] ws error: ${err?.message || 'connection failed'}`);
        try { sock.close(); } catch { /* ignore */ }
      });
    } catch {
      scheduleReconnect();
    }
  }

  return {
    start() {
      stopped = false;
      fetchSpot().catch(() => {});
      connectWs();
      pollTimer = setInterval(() => {
        if (stopped) return;
        const stale = !updatedAt || Date.now() - updatedAt > 10_000;
        if (!ws || ws.readyState !== 1 || stale) fetchSpot().catch(() => {});
      }, 5000);
      pollTimer.unref?.();
    },
    stop() {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearInterval(pollTimer);
      reconnectTimer = null;
      pollTimer = null;
      if (ws) {
        try { ws.close(); } catch { /* ignore */ }
        ws = null;
      }
    },
    snapshot() {
      return { price, updatedAt, source: 'coinbase' };
    },
  };
}
