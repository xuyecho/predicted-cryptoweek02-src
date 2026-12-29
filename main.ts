// Aurora Crypto Momentum — sandbox entrypoint for predicted-crypto-week-02.
//
// The race itself is live: bot.mjs trades a five-coin perpetuals basket on
// predicted.gg from the entrant's own machine during
// 2026-12-28T21:54Z..2027-01-04T21:54Z, tagging every order
// mf1.<commit8>.<n>. This sandbox program is deliberately boring: it runs
// offline with no secrets and copies the bind receipt PREDICTED.json
// ({handle, order, receipt}) from the repository root to the output
// directory, byte for byte, so make.fun can verify the nonce and read the
// agent's signed window snapshot itself. Nothing else written here is
// scored, so nothing else is written: no timestamps, no randomness, no
// reformatting of the JSON (the grader runs this twice and demands
// identical bytes).

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source: string = join(botDir, 'PREDICTED.json');
const destination: string = join(outputDir, 'PREDICTED.json');

// Fail loudly on a malformed bind file rather than copying garbage into the
// output: a valid receipt carries a handle, the resting bind order with its
// mf1:<40-char base32> nonce, and the signed receipt.
const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'));
const doc = parsed as {
  handle?: unknown;
  order?: { client_order_id?: unknown; symbol?: unknown; side?: unknown; qty?: unknown };
  receipt?: { signature?: unknown; order_id?: unknown };
};
const nonce = doc.order?.client_order_id;
if (typeof doc.handle !== 'string' || doc.handle.length === 0) {
  console.error('PREDICTED.json: missing handle');
  process.exit(1);
}
if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  console.error('PREDICTED.json: order.client_order_id is not a bind nonce');
  process.exit(1);
}
if (!doc.receipt || typeof doc.receipt !== 'object') {
  console.error('PREDICTED.json: missing signed receipt');
  process.exit(1);
}
// The bind order is a resting BTC-USD limit buy that must never fill.
// If the receipt in the tree describes anything else — a different
// symbol, a sell, a market-sized quantity — it is not the bind this
// entry was made with, and copying it would bind the entry to the
// wrong order. Fail instead. Fields are only checked when present as
// strings, so a venue that omits an echo field does not break the copy;
// a venue that echoes a *different* value does.
if (typeof doc.order?.symbol === 'string' && doc.order.symbol !== 'BTC-USD') {
  console.error(`PREDICTED.json: bind order symbol is ${doc.order.symbol}, expected BTC-USD`);
  process.exit(1);
}
if (typeof doc.order?.side === 'string' && doc.order.side.toLowerCase() !== 'buy') {
  console.error(`PREDICTED.json: bind order side is ${doc.order.side}, expected buy`);
  process.exit(1);
}
if (typeof doc.order?.qty === 'string') {
  const qty = Number(doc.order.qty);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 0.001) {
    console.error(`PREDICTED.json: bind order qty ${doc.order.qty} is not the resting 0.0001`);
    process.exit(1);
  }
}
// A receipt without any signature material cannot be verified by the
// grader; treat an explicitly empty signature as malformed rather than
// copying a receipt that will silently fail verification downstream.
if (doc.receipt.signature !== undefined
  && (typeof doc.receipt.signature !== 'string' || doc.receipt.signature.length === 0)) {
  console.error('PREDICTED.json: receipt signature is present but empty/not a string');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, destination);
console.log(`copied bind receipt for @${doc.handle} (${nonce}) to ${destination}`);
