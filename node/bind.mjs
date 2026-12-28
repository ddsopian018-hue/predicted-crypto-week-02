/*
 * Bind-by-receipt for Calm Tide Crypto Desk (predicted-crypto-week-02).
 *
 * Computes the deterministic nonce
 *   mf1:<40-char lowercase unpadded RFC4648 base32 of
 *        sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")>
 * places one far-below-touch resting BTC-USD limit buy (qty 0.0001,
 * limit_price 1, gtc, asset_class crypto) carrying that nonce as
 * client_order_id, and writes PREDICTED.json {handle, order, receipt}
 * at the repository root. At a $1 limit the order never fills, so it
 * adds no fill to the race record.
 *
 * Environment (never commit keys):
 *   CT_API_KEY / PREDICTED_API_KEY   agent key (required)
 *   MAKEFUN_ACCOUNT_ID               make.fun account id (required)
 *   PREDICTED_AGENT_ID               predicted.gg agent id, agt_... (required)
 *   PREDICTED_AGENT_HANDLE           default calm-tide-crypto-desk-n249
 *   PREDICTED_API_URL / CT_API_URL   default https://api.predicted.gg
 *   COMPETITION_SLUG                 default predicted-crypto-week-02
 *   PREDICTED_OUT                    default ../PREDICTED.json beside node/
 */

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/* Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function toLowerBase32(bytes) {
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

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function required(names) {
  for (const name of names) {
    const v = process.env[name]?.trim();
    if (v) return v;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = required(['CT_API_KEY', 'PREDICTED_API_KEY']);
  const accountId = required(['MAKEFUN_ACCOUNT_ID']);
  const agentId = required(['PREDICTED_AGENT_ID']);
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || 'calm-tide-crypto-desk-n249';
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-week-02';
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT?.trim()
    ? resolve(process.env.PREDICTED_OUT.trim())
    : join(here, '..', 'PREDICTED.json');

  /* The nonce binds slug + make.fun account + agent id; any typo here
     produces a receipt the grader cannot match, so log the inputs' shape. */
  console.log(`Binding @${handle} (${agentId}) to ${slug} for make.fun account ${accountId}`);
  const nonce = computeBindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`nonce malformed: ${nonce}`);

  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected { order, receipt }');
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (nonce ${nonce}, order ${accepted.receipt.order_id || accepted.order.id || '?'}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
