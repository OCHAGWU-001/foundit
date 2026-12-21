'use strict';
// Automatic App-to-User (A2U) payout engine, shared by the Pi apps.
//
// Flow (Pi docs: Platform API + pi-sdk-integration-guide):
//   1. Preflight: outgoing wallet seed configured, account exists on chain,
//      native balance covers amount + network fee. Nothing is created if
//      preflight fails, so a blocked wallet never leaves orphan payments.
//   2. Idempotency: an existing incomplete server payment with the same
//      metadata.idempotencyKey is resumed (submit or complete), never
//      duplicated. Callers MUST reuse the same key when retrying.
//   3. Create A2U payment via Pi Platform API (server API key).
//   4. Refuse to sign if Pi says the sender is not our outgoing wallet
//      (e.g. outgoing wallet not yet approved/connected in the console).
//   5. Build + sign the blockchain transaction locally with the outgoing
//      wallet seed (PI_WALLET_SEED, server env only, never logged/returned),
//      memo = payment identifier, submit to Pi Horizon.
//   6. Complete the payment via POST /payments/{id}/complete {txid}.
//
// One payout at a time per server instance (Pi sequence-number constraint).
// The endpoint stays ADMIN_SECRET-guarded: "automatic" means the full
// create/sign/submit/complete chain runs without manual steps once the
// operator-approved trigger fires; public clients cannot drain the wallet.
const crypto = require('crypto');
const { createStore, publicQueueRecord, enqueueQueueRecord, updateQueueRecord, withStoreLock } = require('./_store');
const { rateLimited, tooMany, bodyRejected } = require('./_pi');

const NETWORKS = {
  mainnet: { horizon: 'https://api.mainnet.minepi.com', passphrase: 'Pi Network' },
  testnet: { horizon: 'https://api.testnet.minepi.com', passphrase: 'Pi Testnet' },
};

function networkOf(env) {
  const raw = String(env.PI_NETWORK || (env.VERCEL_ENV === 'preview' ? 'testnet' : 'mainnet')).toLowerCase();
  return NETWORKS[raw] ? raw : null;
}
function amountString(amount) {
  // Pi/Stellar amounts: max 7 decimal places.
  return Number(amount).toFixed(7).replace(/\.?0+$/, '');
}
function validAmount(amount, env) {
  const n = Number(amount);
  const cap = Number(env.PI_PAYOUT_MAX_PI || 100);
  if (!Number.isFinite(n) || n <= 0 || n > cap) return null;
  if (Math.abs(n * 1e7 - Math.round(n * 1e7)) > 1e-6) return null;
  return n;
}
function adminOk(req, env) {
  const expected = env.ADMIN_SECRET || '';
  const given = String((req.headers && req.headers['x-admin-secret']) || '');
  if (!expected || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
function fail(status, code, message, extra) {
  return Object.assign(new Error(message), { status, code, extra });
}

// Horizon calls must never hang a payout/refund request forever (Isaac,
// 21 Dec 2026: "Approving…" stuck). Each Horizon step times out and
// returns a clear blocker code; retrying with the SAME idempotencyKey
// resumes the same payment, so a timeout can never double-pay.
const HORIZON_TIMEOUT_MS = 9000;
function withTimeout(promise, label, ms) {
  const limit = ms || HORIZON_TIMEOUT_MS;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(fail(504, 'horizon_timeout',
      `${label} timed out after ${Math.round(limit / 1000)}s. Retry with the SAME idempotencyKey to resume safely.`)), limit);
  });
  return Promise.race([Promise.resolve(promise), timeout])
    .finally(() => clearTimeout(timer));
}

let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function executePayout({ config, input, deps }) {
  const { pi, stellar, env } = deps;
  const horizonTimeoutMs = deps.horizonTimeoutMs || HORIZON_TIMEOUT_MS;
  const now = deps.now || (() => Date.now());
  const { itemId, amount, uid, idempotencyKey, kind } = input;

  const network = networkOf(env);
  if (!network) throw fail(503, 'network_misconfigured', 'PI_NETWORK must be mainnet or testnet.');
  const seed = String(env.PI_WALLET_SEED || '').trim();
  if (!seed) throw fail(503, 'outgoing_wallet_not_configured',
    'Outgoing app wallet seed (PI_WALLET_SEED) is not configured for this environment. Payout not created.');
  let keypair;
  try { keypair = stellar.Keypair.fromSecret(seed); }
  catch (e) { throw fail(503, 'outgoing_wallet_seed_invalid', 'Outgoing app wallet seed is not a valid Pi secret seed. Payout not created.'); }
  const fromAddress = keypair.publicKey();
  const net = NETWORKS[network];
  const server = new stellar.Horizon.Server(net.horizon);

  // Preflight: account + balance, before creating any Pi payment.
  let account;
  try { account = await withTimeout(server.loadAccount(fromAddress), 'Outgoing wallet account load', horizonTimeoutMs); }
  catch (e) {
    if (e && e.code === 'horizon_timeout') {
      throw fail(504, 'outgoing_wallet_horizon_timeout',
        'Pi blockchain (Horizon) did not respond while loading the outgoing app wallet. Payout not created; refund/payout stays pending. Retry with the SAME idempotencyKey.');
    }
    throw fail(503, 'outgoing_wallet_not_funded',
      'Outgoing app wallet account was not found / could not be loaded on the Pi blockchain. It must be approved and funded (float) before payouts can send. Payout not created.');
  }
  let feeStroops = 100000; // 0.01 Pi
  try {
    if (typeof server.fetchBaseFee === 'function') {
      const f = Number(await withTimeout(server.fetchBaseFee(), 'Base fee fetch', Math.min(horizonTimeoutMs, 3000)));
      if (Number.isFinite(f) && f > 0) feeStroops = Math.max(f, 100000);
    }
  } catch (e) { /* fall back to 0.01 Pi */ }
  const native = (account.balances || []).find(b => b.asset_type === 'native');
  const balance = native ? Number(native.balance) : 0;
  if (!(balance >= amount + feeStroops / 1e7)) {
    throw fail(503, 'outgoing_wallet_insufficient_balance',
      `Outgoing app wallet balance (${balance} Pi) does not cover payout ${amount} Pi + network fee. Top up the outgoing float from the receiving wallet. Payout not created.`,
      { balance, network });
  }

  const metadata = { [config.itemField]: itemId, kind: kind || config.kind, idempotencyKey };
  const memo = `${config.memoLabel} ${itemId}`.slice(0, 120);

  // Idempotent resume: same key already created -> finish that payment.
  let payment = null;
  try {
    const incomplete = await pi('/payments/incomplete_server_payments', { method: 'GET' });
    const list = (incomplete && incomplete.incomplete_server_payments) || [];
    payment = list.find(p => p && p.metadata && p.metadata.idempotencyKey === idempotencyKey) || null;
  } catch (e) {
    // Fail closed: Pi does not dedupe by metadata, so creating without
    // knowing whether this key already has a payment risks a double-pay.
    throw fail(502, 'incomplete_check_failed',
      'Could not check for an existing payout with this idempotencyKey. Nothing created; retry with the SAME idempotencyKey.',
      { network });
  }

  if (payment) {
    if (String(payment.user_uid) !== String(uid) || Math.abs(Number(payment.amount) - amount) > 1e-7) {
      throw fail(409, 'idempotency_key_conflict', 'Idempotency key already used for a different payout. Refusing to pay twice.');
    }
  } else {
    payment = await pi('/payments', { body: { payment: { amount, memo, metadata, uid } } });
  }

  const paymentId = payment && payment.identifier;
  const toAddress = payment && (payment.to_address || payment.recipient);
  if (!paymentId || !toAddress) {
    throw fail(502, 'payment_create_unexpected', 'Pi did not return a payment identifier/recipient. No transaction signed.');
  }
  if (payment.direction && payment.direction !== 'app_to_user') {
    throw fail(502, 'payment_direction_unexpected', 'Pi payment is not app_to_user. No transaction signed.', { paymentId });
  }
  if (payment.from_address && payment.from_address !== fromAddress) {
    // Pi would pay from a different wallet than the seed we hold: the
    // outgoing wallet is not the connected/approved one. Never sign.
    try { await pi(`/payments/${paymentId}/cancel`, {}); } catch (e) { /* best effort */ }
    throw fail(409, 'outgoing_wallet_mismatch',
      'Pi payment sender does not match the configured outgoing app wallet (outgoing wallet likely not approved/connected yet). No transaction signed.',
      { paymentId, network });
  }

  let txid = payment.transaction && payment.transaction.txid;
  if (!txid) {
    // Reload account for a fresh sequence number right before signing.
    let fresh;
    try { fresh = await withTimeout(server.loadAccount(fromAddress), 'Outgoing wallet account reload', horizonTimeoutMs); }
    catch (e) {
      throw fail(e && e.code === 'horizon_timeout' ? 504 : 502,
        e && e.code === 'horizon_timeout' ? 'payout_horizon_timeout' : 'payout_account_reload_failed',
        'Could not reload the outgoing app wallet before signing. No transaction signed. Retry with the SAME idempotencyKey to resume this payment safely.',
        { paymentId, network });
    }
    const tx = new stellar.TransactionBuilder(fresh, {
      fee: String(feeStroops),
      networkPassphrase: net.passphrase,
      timebounds: { minTime: 0, maxTime: Math.floor(now() / 1000) + 180 },
    })
      .addOperation(stellar.Operation.payment({
        destination: toAddress,
        asset: stellar.Asset.native(),
        amount: amountString(amount),
      }))
      .addMemo(stellar.Memo.text(paymentId))
      .build();
    tx.sign(keypair);
    try {
      const submitted = await withTimeout(server.submitTransaction(tx), 'Payout transaction submission', horizonTimeoutMs);
      txid = submitted && (submitted.hash || submitted.id);
    } catch (e) {
      // Ambiguous submit: check whether Pi already recorded a transaction.
      try {
        const check = await pi(`/payments/${paymentId}`, { method: 'GET' });
        txid = check && check.transaction && check.transaction.txid;
      } catch (e2) { /* fall through */ }
      if (!txid) {
        const timedOut = e && e.code === 'horizon_timeout';
        throw fail(timedOut ? 504 : 502, timedOut ? 'payout_submit_timeout' : 'payout_submit_failed',
          timedOut
            ? 'Blockchain submission timed out and Pi has not recorded a transaction yet. It may still land; retry with the SAME idempotencyKey — the existing payment is resumed/checked first, never duplicated.'
            : 'Blockchain submission failed. Retry with the SAME idempotencyKey to resume this payment safely.',
          { paymentId, network });
      }
    }
    if (!txid) {
      throw fail(502, 'payout_submit_unconfirmed',
        'Submission returned no txid. Retry with the SAME idempotencyKey to resume safely.',
        { paymentId, network });
    }
  }

  let completed;
  try {
    completed = await pi(`/payments/${paymentId}/complete`, { body: { txid } });
  } catch (e) {
    throw fail(502, 'payout_submitted_completion_pending',
      'Payout transaction submitted but Pi completion not confirmed. Retry with the SAME idempotencyKey; it will only complete, not pay again.',
      { paymentId, txid, network });
  }
  return {
    ok: true, payoutSent: true, paymentId, txid, amount, network,
    fromAddress, toAddress,
    status: (completed && completed.status) || null,
  };
}

function makePayoutHandler(config, depsOverride) {
  return async (req, res) => {
    const { json } = require('./_pi');
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    if (rateLimited(req, 'admin-payout', 30, 60000)) return tooMany(res);
    if (bodyRejected(req, res)) return undefined;
    const env = (depsOverride && depsOverride.env) || process.env;
    if (!adminOk(req, env)) {
      return json(res, 403, { error: 'Payout requires operator approval (admin secret).' });
    }
    const body = req.body || {};
    const itemId = body.itemId || body[config.itemField];
    const uid = body.uid;
    const idempotencyKey = String(body.idempotencyKey || '');
    const amount = validAmount(body.amount, env);
    if (!itemId || !uid || amount === null ||
        String(itemId).length > 96 || String(uid).length > 128 ||
        (body.paymentId && !/^[A-Za-z0-9_-]{1,128}$/.test(String(body.paymentId)))) {
      return json(res, 400, { error: `${config.itemField}/itemId, uid and a positive amount (max ${env.PI_PAYOUT_MAX_PI || 100} Pi, 7dp) required` });
    }
    if (!/^[A-Za-z0-9:_-]{8,64}$/.test(idempotencyKey)) {
      return json(res, 400, { error: 'idempotencyKey required (8-64 chars: letters, digits, : _ -). Reuse the same key on retry so a payout can never double-send.' });
    }
    const kind = body.kind === 'refund' ? `${config.kind}_refund` : config.kind;
    // Durable queue (optional store): same idempotencyKey, recipient uid
    // server-only. Logs-only fallback when unconfigured; a store outage
    // never blocks the payout attempt itself.
    const store = (depsOverride && depsOverride.store) || createStore({ env });
    try {
      return await withStoreLock(store, 'payout', async () => {
    let queued = { stored: false, record: null, code: 'store_not_configured' };
    try {
      queued = await enqueueQueueRecord(store, {
        id: idempotencyKey, kind: body.kind === 'refund' ? 'refund' : 'reward_payout',
        amount, itemId: String(itemId), tagCode: String(itemId),
        paymentId: body.paymentId ? String(body.paymentId) : null,
        network: store.network, uid: String(uid),
      });
    } catch (e) {
      if (e.code === 'queue_idempotency_conflict') {
        return json(res, 409, { error: e.message, code: e.code, payoutSent: false });
      }
      queued = { stored: false, record: null, code: e.code || 'store_unavailable' };
    }
    if (queued.record && queued.record.status === 'manual_sent') {
      // Paid manually from the receiving (WRP) wallet: terminal, never
      // execute the automatic payout for this key again.
      return json(res, 200, { ok: true, payoutSent: true, alreadySent: true,
        paidManual: true, stored: true, txid: queued.record.txid,
        amount, network: queued.record.network, queue: publicQueueRecord(queued.record) });
    }
    if (queued.record && queued.record.status === 'sent') {
      return json(res, 200, { ok: true, payoutSent: true, alreadySent: true, stored: true,
        paymentId: queued.record.payoutPaymentId, txid: queued.record.txid,
        amount, network: queued.record.network, queue: publicQueueRecord(queued.record) });
    }
    if (queued.stored) {
      await updateQueueRecord(store, idempotencyKey, { status: 'pending', code: null },
        { incrementAttempt: true }).catch(() => {});
    }
    try {
      const deps = depsOverride || {
        pi: require('./_pi').pi,
        stellar: require('@stellar/stellar-sdk'),
        env,
      };
      const result = await serialized(() => executePayout({
        config, deps, input: { itemId: String(itemId), amount, uid: String(uid), idempotencyKey, kind },
      }));
      let queueRecord = null;
      if (queued.stored) {
        const updated = await updateQueueRecord(store, idempotencyKey, {
          status: 'sent', code: 'payout_sent', payoutPaymentId: result.paymentId,
          txid: result.txid, network: result.network || store.network,
        }).catch(() => null);
        queueRecord = updated && updated.record;
      }
      await require('./_admin').emitAdminAlert('payout_sent', {
        app: config.app, amount, paymentId: result.paymentId,
        code: 'payout_sent', network: result.network, kind,
      }, (depsOverride && depsOverride.alertDeps) || { env }).catch(() => {});
      const { fromAddress, toAddress, ...publicResult } = result;
      return json(res, 200, Object.assign(publicResult,
        { stored: queued.stored, queue: publicQueueRecord(queueRecord) }));
    } catch (e) {
      let queueRecord = null;
      if (queued.stored) {
        const updated = await updateQueueRecord(store, idempotencyKey, {
          status: 'blocked', code: e.code || 'payout_failed',
          payoutPaymentId: (e.extra && e.extra.paymentId) || null,
          txid: (e.extra && e.extra.txid) || null,
        }).catch(() => null);
        queueRecord = updated && updated.record;
      }
      await require('./_admin').emitAdminAlert('payout_pending', {
        app: config.app, amount, paymentId: (e.extra && e.extra.paymentId) || null,
        code: e.code || 'payout_failed',
        network: (e.extra && e.extra.network) || null, kind,
      }, (depsOverride && depsOverride.alertDeps) || { env }).catch(() => {});
      return json(res, e.status || 500, Object.assign(
        { error: e.message, code: e.code || 'payout_failed', payoutSent: false,
          stored: queued.stored, queue: publicQueueRecord(queueRecord) }, e.extra || {}));
    }
      });
    } catch (e) {
      return json(res, e.status || 500, { error: e.message,
        code: e.code || 'payout_failed', payoutSent: false });
    }
  };
}

function executePayoutSerialized(args) { return serialized(() => executePayout(args)); }
module.exports = { makePayoutHandler, executePayout, executePayoutSerialized, networkOf, amountString, validAmount, withTimeout, HORIZON_TIMEOUT_MS };
