'use strict';
// Admin alerts + status (Isaac, 21 Dec 2026): Isaac must be able to see
// refund requests and payout outcomes without a database. Every refund /
// payout outcome emits one structured, searchable server log line
// (PI_ADMIN_ALERT {...json}) that shows in Vercel Logs, and optionally
// POSTs the same JSON to ADMIN_ALERT_WEBHOOK_URL (e.g. a chat/automation
// webhook Isaac controls). Alerts carry only app, event, amount,
// paymentId, code, network and timestamp — never uid, wallet addresses,
// seeds, API keys or access tokens. A webhook failure/timeout never
// blocks or changes the refund/payout result.
const crypto = require('crypto');
const { createStore, queueCounts } = require('./_store');

const NETWORKS = {
  mainnet: { horizon: 'https://api.mainnet.minepi.com' },
  testnet: { horizon: 'https://api.testnet.minepi.com' },
};
const WEBHOOK_TIMEOUT_MS = 3000;
const STATUS_HORIZON_TIMEOUT_MS = 5000;

function networkOf(env) {
  const raw = String((env && env.PI_NETWORK) ||
    (env && env.VERCEL_ENV === 'preview' ? 'testnet' : 'mainnet')).toLowerCase();
  return NETWORKS[raw] ? raw : null;
}
function adminOk(req, env) {
  const expected = String((env && env.ADMIN_SECRET) || '');
  const headers = (req && req.headers) || {};
  let given = String(headers['x-admin-secret'] || '');
  if (!given && /^Bearer\s+/i.test(String(headers.authorization || ''))) {
    given = String(headers.authorization).replace(/^Bearer\s+/i, '');
  }
  if (!expected || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
function cleanString(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).slice(0, max || 128);
  return s || null;
}
// Allowlist sanitizer: anything not named here (uid, addresses, seeds,
// tokens, item contents) can never reach logs or the webhook.
function sanitizeAlert(event, fields, now) {
  const f = fields || {};
  const amount = Number(f.amount);
  return {
    type: 'pi_admin_alert',
    event: cleanString(event, 64),
    app: cleanString(f.app, 64),
    amount: Number.isFinite(amount) ? amount : null,
    paymentId: cleanString(f.paymentId, 128),
    refundPaymentId: cleanString(f.refundPaymentId, 128),
    code: cleanString(f.code, 96),
    network: cleanString(f.network, 32),
    kind: cleanString(f.kind, 64),
    timestamp: new Date(now ? now() : Date.now()).toISOString(),
  };
}
async function emitAdminAlert(event, fields, deps) {
  const d = deps || {};
  const env = d.env || process.env;
  const logger = d.logger || console;
  const payload = sanitizeAlert(event, fields, d.now);
  try { logger.log(`PI_ADMIN_ALERT ${JSON.stringify(payload)}`); } catch (e) { /* logging must never break payments */ }
  const url = String(env.ADMIN_ALERT_WEBHOOK_URL || '').trim();
  const result = { logged: true, webhookConfigured: Boolean(url), webhookDelivered: false, payload };
  if (!url) return result;
  let parsed;
  try { parsed = new URL(url); } catch (e) { return result; }
  const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) return result;
  const fetchImpl = d.fetch || global.fetch;
  if (typeof fetchImpl !== 'function') return result;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), d.webhookTimeoutMs || WEBHOOK_TIMEOUT_MS) : null;
  try {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl ? ctrl.signal : undefined,
    });
    result.webhookDelivered = Boolean(r && r.ok);
  } catch (e) {
    result.webhookDelivered = false; // failure never blocks the refund/payout
  } finally {
    if (timer) clearTimeout(timer);
  }
  return result;
}
function maskAddress(address) {
  const s = String(address || '');
  return s.length > 10 ? `${s.slice(0, 4)}...${s.slice(-4)}` : null;
}
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('Horizon timed out'), { code: 'horizon_timeout' })), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}
function paymentSummary(p) {
  const st = (p && p.status) || {};
  const amount = Number(p && p.amount);
  return {
    paymentId: cleanString(p && p.identifier, 128),
    amount: Number.isFinite(amount) ? amount : null,
    direction: cleanString(p && p.direction, 32),
    network: cleanString(p && p.network, 32),
    kind: cleanString(p && p.metadata && p.metadata.kind, 64),
    status: {
      developerApproved: Boolean(st.developer_approved),
      transactionVerified: Boolean(st.transaction_verified),
      developerCompleted: Boolean(st.developer_completed),
      cancelled: Boolean(st.cancelled || st.user_cancelled),
      hasTransaction: Boolean(p && p.transaction && p.transaction.txid),
    },
  };
}
// GET/POST /api/admin/status — ADMIN_SECRET only (x-admin-secret header or
// Bearer). Live snapshot, no database: network, outgoing wallet configured
// + masked address + balance when Horizon answers in time, incomplete
// server (A2U) payments aggregate, and which alert/config pieces are set.
// Also reports whether the optional Upstash store is configured and the
// refund/payout queue counts by status (counts only — never queue uids).
// Never returns seeds, API keys, uids or full wallet addresses.
function makeAdminStatusHandler(config, depsOverride) {
  return async (req, res) => {
    const { pi, json } = (depsOverride && depsOverride.piJson) || require('./_pi');
    if (!['GET', 'POST'].includes(req.method)) return json(res, 405, { error: 'GET or POST only' });
    // Slow admin-secret guessing and Horizon/Pi/Redis fan-out per call.
    const { rateLimited, tooMany, bodyRejected } = require('./_pi');
    if (rateLimited(req, 'admin-status', 30, 60000)) return tooMany(res);
    if (req.method === 'POST' && bodyRejected(req, res)) return undefined;
    const env = (depsOverride && depsOverride.env) || process.env;
    if (!adminOk(req, env)) return json(res, 403, { error: 'Admin status requires the admin secret.' });
    const network = networkOf(env);
    const out = {
      ok: true,
      app: cleanString(config && config.app, 64),
      network,
      timestamp: new Date((depsOverride && depsOverride.now ? depsOverride.now() : Date.now())).toISOString(),
      config: {
        adminSecretConfigured: Boolean(env.ADMIN_SECRET),
        piApiKeyConfigured: Boolean(env.PI_API_KEY),
        alertWebhookConfigured: Boolean(String(env.ADMIN_ALERT_WEBHOOK_URL || '').trim()),
        storeConfigured: Boolean((depsOverride && depsOverride.store)
          ? depsOverride.store.configured
          : require('./_store').storeConfigured(env)),
      },
      store: { configured: false, provider: null, mode: 'logs-only', network,
        queue: { total: null, byStatus: { pending: null, blocked: null, sent: null, manual_sent: null }, code: 'store_not_configured' } },
      outgoing: {
        configured: Boolean(String(env.PI_WALLET_SEED || '').trim()),
        seedValid: false,
        addressMasked: null,
        horizonReachable: false,
        balancePi: null,
        code: null,
      },
      incompleteServerPayments: { count: null, totalAmountPi: null, payments: [], code: null },
    };
    if (!network) out.outgoing.code = 'network_misconfigured';
    const seed = String(env.PI_WALLET_SEED || '').trim();
    if (seed && network) {
      try {
        const stellar = (depsOverride && depsOverride.stellar) || require('@stellar/stellar-sdk');
        const keypair = stellar.Keypair.fromSecret(seed);
        out.outgoing.seedValid = true;
        out.outgoing.addressMasked = maskAddress(keypair.publicKey());
        const server = new stellar.Horizon.Server(NETWORKS[network].horizon);
        const account = await withTimeout(
          server.loadAccount(keypair.publicKey()),
          (depsOverride && depsOverride.horizonTimeoutMs) || STATUS_HORIZON_TIMEOUT_MS);
        const native = (account.balances || []).find(b => b.asset_type === 'native');
        out.outgoing.horizonReachable = true;
        out.outgoing.balancePi = native ? Number(native.balance) : 0;
      } catch (e) {
        out.outgoing.code = (e && e.code) ||
          (out.outgoing.seedValid ? 'outgoing_wallet_not_funded_or_unreachable' : 'outgoing_wallet_seed_invalid');
      }
    } else if (!seed) {
      out.outgoing.code = 'outgoing_wallet_not_configured';
    }
    try {
      const data = await pi('/payments/incomplete_server_payments', { method: 'GET' });
      const list = Array.isArray(data && data.incomplete_server_payments)
        ? data.incomplete_server_payments : [];
      out.incompleteServerPayments.count = list.length;
      out.incompleteServerPayments.totalAmountPi =
        Math.round(list.reduce((sum, p) => sum + (Number(p && p.amount) || 0), 0) * 1e7) / 1e7;
      out.incompleteServerPayments.payments = list.slice(0, 50).map(paymentSummary);
    } catch (e) {
      out.incompleteServerPayments.code = (e && e.code) || 'incomplete_payments_unavailable';
    }
    try {
      const store = (depsOverride && depsOverride.store) || createStore({ env });
      out.store = Object.assign(store.status(), { queue: await queueCounts(store) });
      out.config.storeConfigured = store.configured;
    } catch (e) {
      const store = (depsOverride && depsOverride.store) || createStore({ env });
      out.store = Object.assign(store.status(), {
        queue: { total: null, byStatus: { pending: null, blocked: null, sent: null, manual_sent: null },
          code: e.code || 'store_unavailable' },
      });
      out.config.storeConfigured = store.configured;
    }
    return json(res, 200, out);
  };
}
module.exports = {
  emitAdminAlert, sanitizeAlert, makeAdminStatusHandler,
  adminOk, networkOf, maskAddress, paymentSummary,
  WEBHOOK_TIMEOUT_MS, STATUS_HORIZON_TIMEOUT_MS,
};
