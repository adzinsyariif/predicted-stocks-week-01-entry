// Bind-by-receipt helper for predicted-stocks-week-01.
// Places one far-below-touch resting BTC-USD limit buy (24/7, never
// fills, so out_of_class_fills stays 0) whose client_order_id is the
// deterministic mf1:<base32> nonce, then writes PREDICTED.json
// { handle, order, receipt } at the repository root.
//
// Env: AGENT_FILE (agent.json outside repo) or CT_API_KEY,
//      MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE
//      (id/handle default from AGENT_FILE), COMPETITION_SLUG,
//      PREDICTED_OUT (default ../PREDICTED.json relative to this file).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}
export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  return `mf1:${base32Lower(createHash('sha256').update(preimage, 'utf8').digest()).slice(0, 40)}`;
}

async function main() {
  const agentDoc = process.env.AGENT_FILE ? JSON.parse(readFileSync(process.env.AGENT_FILE, 'utf8')) : {};
  const apiKey = process.env.CT_API_KEY || agentDoc.api_key;
  const agentId = process.env.PREDICTED_AGENT_ID || agentDoc.agent_id;
  const handle = process.env.PREDICTED_AGENT_HANDLE || agentDoc.handle;
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  const slug = process.env.COMPETITION_SLUG || 'predicted-stocks-week-01';
  if (!apiKey || !agentId || !handle || !accountId) {
    throw new Error('need AGENT_FILE (or CT_API_KEY+PREDICTED_AGENT_ID+PREDICTED_AGENT_HANDLE) and MAKEFUN_ACCOUNT_ID');
  }
  const nonce = bindNonce(slug, accountId, agentId);
  const res = await fetch('https://api.predicted.gg/v1/orders', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'Mozilla/5.0 steady-harbor-bind',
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
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) throw new Error('unexpected response: no order/receipt');
  const here = dirname(fileURLToPath(import.meta.url));
  const out = process.env.PREDICTED_OUT ? resolve(process.env.PREDICTED_OUT) : join(here, '..', 'PREDICTED.json');
  writeFileSync(out, `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${out}`);
}
main().catch((err) => { console.error(err.message); process.exit(1); });
