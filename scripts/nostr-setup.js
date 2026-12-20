#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * LuckyNonce Nostr helper CLI:
 *   node scripts/nostr-setup.js --generate         Generate a fresh keypair for .env
 *   node scripts/nostr-setup.js --publish-profile  Publish kind:0 profile metadata to relays
 */
import { loadConfig } from '../src/config.js';
import {
  generatePrivateKeyHex,
  getPublicKey,
  hexToNpub,
  normalizePrivateKeyHex,
  signNostrEvent,
} from '../src/nostr/bip340.js';
import { DEFAULT_NOSTR_RELAYS, publishToRelays } from '../src/nostrBot.js';

const args = new Set(process.argv.slice(2));

if (args.has('--generate')) {
  const privHex = generatePrivateKeyHex();
  const pubHex = getPublicKey(privHex);
  const npub = hexToNpub(pubHex);
  console.log('Generated new LuckyNonce Nostr keypair (keep NOSTR_PRIVATE_KEY secret, never commit it):');
  console.log('');
  console.log(`NOSTR_BOT_ENABLED=true`);
  console.log(`NOSTR_PRIVATE_KEY=${privHex}`);
  console.log(`NOSTR_PUBKEY=${pubHex}`);
  console.log('');
  console.log(`Public npub: ${npub}`);
  console.log(`View profile: https://njump.me/${npub}`);
  console.log('');
  console.log('Next: paste the 3 NOSTR_* lines into /opt/luckynonce/.env, restart the container,');
  console.log('and run: node scripts/nostr-setup.js --publish-profile');
  process.exit(0);
}

if (args.has('--publish-profile')) {
  const config = loadConfig();
  const privHex = normalizePrivateKeyHex(config.nostrBot?.privateKey || process.env.NOSTR_PRIVATE_KEY || '');
  if (!privHex) {
    console.error('Error: NOSTR_PRIVATE_KEY is missing or invalid in .env / environment.');
    process.exit(1);
  }
  const pubHex = getPublicKey(privHex);
  const relays = config.nostrBot?.relays?.length ? config.nostrBot.relays : DEFAULT_NOSTR_RELAYS;
  const profile = {
    name: 'LuckyNonce',
    display_name: 'LuckyNonce',
    about: 'Free, open-source Bitcoin solo & shared-room mining — no logins, no accounts, 0% fee. Live block alerts, closest hashes, and hashrate records.',
    website: config.nostrBot?.siteUrl || 'https://luckynonce.com',
    picture: 'https://luckynonce.com/icons/icon-512.png',
    nip05: '_@luckynonce.com',
  };
  const event = signNostrEvent({
    privKeyHex: privHex,
    kind: 0,
    content: JSON.stringify(profile),
    tags: [],
  });
  const res = await publishToRelays(event, { relays });
  console.log(`Published kind:0 profile for ${hexToNpub(pubHex)} (${res.acceptedCount}/${res.totalRelays} relays accepted)`);
  for (const r of res.results) {
    console.log(`  ${r.ok ? 'OK  ' : 'FAIL'} ${r.relay}${r.message ? ` (${r.message})` : ''}`);
  }
  process.exit(res.ok ? 0 : 1);
}

console.log('Usage:');
console.log('  node scripts/nostr-setup.js --generate');
console.log('  node scripts/nostr-setup.js --publish-profile');
process.exit(2);
