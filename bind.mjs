// Bind-by-receipt for predicted-crypto-week-02, written for this entry.
//
// Computes the deterministic nonce
//   mf1: + base32(sha256("makefun predicted bind v1\n<slug>\n<account>\n<agent>"))[:40]
// places one resting BTC-USD limit buy (qty 0.0001 @ $1, gtc) that can never
// fill, and writes PREDICTED.json {handle, order, receipt} at the repo root.
//
// Env: PREDICTED_PRIVATE_FILE (agent api_key/handle/agent_id JSON),
//      MAKEFUN_ACCOUNT_ID, optional COMPETITION_SLUG / PREDICTED_OUT.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8')
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

async function main() {
  const privFile = process.env.PREDICTED_PRIVATE_FILE;
  if (!privFile) throw new Error('Set PREDICTED_PRIVATE_FILE');
  const priv = JSON.parse(readFileSync(privFile, 'utf8'));
  const apiKey = priv.api_key || priv.apiKey;
  const handle = priv.handle;
  const agentId = priv.agent_id || priv.agentId || priv.id;
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  if (!apiKey || !handle || !agentId) throw new Error('private file needs api_key, handle, agent_id');
  if (!accountId) throw new Error('Set MAKEFUN_ACCOUNT_ID');
  const slug = process.env.COMPETITION_SLUG || 'predicted-crypto-week-02';
  const outPath = resolve(process.env.PREDICTED_OUT || join(HERE, 'PREDICTED.json'));
  const nonce = bindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const res = await fetch('https://api.predicted.gg/v1/orders', {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) throw new Error('expected {order, receipt}');
  writeFileSync(outPath, JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2) + '\n', 'utf8');
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
