#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * One-time local PKCE helper to mint X OAuth 2.0 tokens with `offline.access`
 * (so LuckyNonce receives a refresh_token and stays authenticated indefinitely).
 *
 * Usage:
 *   X_CLIENT_ID="..." X_CLIENT_SECRET="..." node scripts/x-oauth2-auth.js
 *
 * Make sure your X App's "User authentication settings" includes:
 *   Callback URI / Redirect URL: http://127.0.0.1:8787/callback
 */
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

const clientId = (process.env.X_CLIENT_ID || '').trim();
const clientSecret = (process.env.X_CLIENT_SECRET || '').trim();
const redirectUri = (process.env.X_REDIRECT_URI || 'http://127.0.0.1:8787/callback').trim();

if (!clientId) {
  console.error('Error: set X_CLIENT_ID (and X_CLIENT_SECRET if confidential app) before running.');
  process.exit(1);
}

const parsedRedirect = new URL(redirectUri);
const listenPort = Number(parsedRedirect.port) || 8787;
const listenHost = parsedRedirect.hostname || '127.0.0.1';
const callbackPath = parsedRedirect.pathname || '/callback';

const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const state = randomBytes(16).toString('hex');

const authUrl = new URL('https://x.com/i/oauth2/authorize');
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('client_id', clientId);
authUrl.searchParams.set('redirect_uri', redirectUri);
authUrl.searchParams.set('scope', 'tweet.read tweet.write users.read offline.access');
authUrl.searchParams.set('state', state);
authUrl.searchParams.set('code_challenge', challenge);
authUrl.searchParams.set('code_challenge_method', 'S256');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${listenHost}:${listenPort}`);
  if (url.pathname !== callbackPath) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const err = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const retState = url.searchParams.get('state');
  if (err || !code || retState !== state) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end(`Authorization failed: ${err || 'invalid state/code'}`);
    console.error(`\nAuthorization failed: ${err || 'invalid state/code'}`);
    server.close();
    process.exit(1);
  }

  try {
    const body = new URLSearchParams({
      code,
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (clientSecret) {
      headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
    }
    const tokenRes = await fetch('https://api.x.com/2/oauth2/token', {
      method: 'POST',
      headers,
      body: body.toString(),
    });
    const data = await tokenRes.json();
    if (!tokenRes.ok || !data?.access_token) {
      throw new Error(`HTTP ${tokenRes.status}: ${JSON.stringify(data)}`);
    }

    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Success! You can close this browser tab and return to Terminal.');

    console.log('\nSuccess! Add these lines to /opt/luckynonce/.env:\n');
    console.log('X_BOT_ENABLED=true');
    console.log(`X_CLIENT_ID="${clientId}"`);
    if (clientSecret) console.log(`X_CLIENT_SECRET="${clientSecret}"`);
    console.log(`X_OAUTH2_ACCESS_TOKEN="${data.access_token}"`);
    if (data.refresh_token) {
      console.log(`X_OAUTH2_REFRESH_TOKEN="${data.refresh_token}"`);
    } else {
      console.warn('\nWarning: No refresh_token returned — make sure offline.access was approved.');
    }
    server.close();
    process.exit(0);
  } catch (ex) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(`Token exchange failed: ${ex.message}`);
    console.error('\nToken exchange failed:', ex.message);
    server.close();
    process.exit(1);
  }
});

server.listen(listenPort, listenHost, () => {
  console.log(`Listening for X OAuth2 callback on ${redirectUri}`);
  console.log('\n1. Make sure Callback URI is set to:', redirectUri);
  console.log('2. Open this URL in the browser where @lucky_nonce is signed in:\n');
  console.log(authUrl.toString());
  console.log('\nWaiting for authorization...');
});
