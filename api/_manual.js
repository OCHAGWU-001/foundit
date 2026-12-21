'use strict';
// Manual payout while Pi outgoing (A2U) approval is blocked (21 Dec 2026):
// the operator pays finder rewards / refunds MANUALLY from the receiving
// (WRP) wallet in Pi Wallet, then marks the queue record manual_sent so
// automatic retries can never double-pay. No payment is made by this code.
//
// Privacy: a recipient may VOLUNTARILY supply their PUBLIC Pi address
// (starts with G; never a seed/passphrase). It is tied server-side to the
// Pi-verified uid (/me), stored only in private server records, and is
// returned ONLY by the dedicated ADMIN_SECRET manual-pay queue endpoint
// below — never in public tag/report views, owner views, client status,
// logs or admin alerts. Audit alert `manual_payout_sent` is allowlisted
// (app/amount/paymentId/code/network/kind) with no address/uid/txid.
const L = require('../logic');
const {
  createStore, publicQueueRecord, getQueueRecord, listQueueByStatus,
  listQueueForRecipient, markQueueManualSent, getPayoutAddress,
  setPayoutAddress, updateQueueRecord, withStoreLock, hashUid,
  TERMINAL_QUEUE_STATUSES,
} = require('./_store');
const { rateLimited, tooMany, bodyRejected } = require('./_pi');
const { adminOk, emitAdminAlert } = require('./_admin');

const MAX_MANUAL_LIST = 100;

function depsOf(depsOverride) {
  const d = depsOverride || {};
  const env = d.env || process.env;
  const { pi, json } = d.piJson || require('./_pi');
  const store = d.store || createStore({ env, fetch: d.storeFetch, now: d.now });
  return { d, env, pi, json, store, now: d.now || (() => Date.now()) };
}
function bearer(req) {
  return String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
}
async function requireMe(req, res, ctx) {
  const token = bearer(req);
  if (!token || token.length > 4096) { ctx.json(res, 401, { error: 'Missing Pi access token' }); return null; }
  const me = await ctx.pi('/me', { method: 'GET', token });
  if (!me || !me.uid) { ctx.json(res, 401, { error: 'Pi sign-in could not be verified' }); return null; }
  return me;
}
function maskAddress(address) {
  const s = String(address || '');
  return s.length > 10 ? `${s.slice(0, 4)}...${s.slice(-4)}` : null;
}
function queryOf(req) {
  try {
    if (req.query && typeof req.query === 'object') return req.query;
    return Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams.entries());
  } catch (e) { return {}; }
}

// POST /api/payout-address {payoutAddress} -> set own voluntary public
// address (Pi-authenticated; uid from /me, never the body). Empty string
// or {action:'clear'} removes it. Also refreshes the private address on
// the recipient's own non-terminal queue records and finder reports, so
// an address added after a payout queued is still usable manually.
// Response carries only a masked confirmation, never the full address.
function makePayoutAddressHandler(depsOverride) {
  return async (req, res) => {
    const ctx = depsOf(depsOverride);
    if (req.method !== 'POST') return ctx.json(res, 405, { error: 'POST only' });
    if (rateLimited(req, 'payout-address', 30, 60000)) return tooMany(res);
    if (bodyRejected(req, res)) return undefined;
    try {
      const me = await requireMe(req, res, ctx); if (!me) return undefined;
      const body = req.body || {};
      const clearing = body.action === 'clear' ||
        (body.payoutAddress !== undefined && String(body.payoutAddress).trim() === '');
      if (!clearing && body.payoutAddress === undefined) {
        return ctx.json(res, 400, { error: 'payoutAddress required (public Pi address starting with G), or action:"clear".' });
      }
      const err = clearing ? null : L.payoutAddressError(body.payoutAddress);
      if (err) return ctx.json(res, 400, { error: err, code: 'invalid_payout_address' });
      const address = clearing ? null : String(body.payoutAddress).trim();
      if (!ctx.store.configured) {
        return ctx.json(res, 202, { ok: true, stored: false, code: 'store_not_configured',
          payoutAddressSet: false,
          note: 'Server storage is not configured yet, so your payout address was not stored.' });
      }
      await setPayoutAddress(ctx.store, me.uid, address);
      // Refresh private copies on own pending/blocked queue records and
      // own finder reports (bounded by the recipient/finder indexes).
      const queued = await listQueueForRecipient(ctx.store, me.uid).catch(() => []);
      let queueUpdated = 0;
      for (const r of queued.slice(0, 100)) {
        if (TERMINAL_QUEUE_STATUSES.includes(r.status)) continue;
        if ((r.payoutAddress || null) === address) continue;
        const u = await updateQueueRecord(ctx.store, r.id, { payoutAddress: address }).catch(() => null);
        if (u && u.stored) queueUpdated++;
      }
      const reports = await ctx.store.listRecords(
        ctx.store.key('index', 'finder-reports', hashUid(me.uid))).catch(() => []);
      for (const r of reports.slice(0, 100)) {
        if (!r || String(r.finderUid || '') !== String(me.uid)) continue;
        if ((r.payoutAddress || null) === address) continue;
        r.payoutAddress = address;
        r.updatedAt = new Date(ctx.now()).toISOString();
        await ctx.store.setJSON(ctx.store.key('report', r.id), r).catch(() => {});
      }
      return ctx.json(res, 200, { ok: true, stored: true,
        payoutAddressSet: Boolean(address),
        payoutAddressMasked: maskAddress(address), queueUpdated,
        note: address
          ? 'Public payout address saved privately for manual payout. It is never shown publicly or to the item owner.'
          : 'Payout address removed.' });
    } catch (e) { return ctx.json(res, e.status || 500, { error: e.message, code: e.code || undefined }); }
  };
}

// Admin view of one queue record: the ONLY place payoutAddress leaves the
// server, and only to the ADMIN_SECRET holder who must pay it manually.
function manualQueueView(record, payoutAddress, duplicateItemWarning) {
  return {
    idempotencyKey: record.id || null,
    kind: record.kind || null,
    status: record.status || null,
    amount: Number.isFinite(Number(record.amount)) ? Number(record.amount) : null,
    itemId: record.itemId || null,
    tagCode: record.tagCode || record.itemId || null,
    paymentId: record.paymentId || null,
    payoutAddress: payoutAddress || null,
    payoutAddressSet: Boolean(payoutAddress),
    code: record.code || null,
    attempts: Number(record.attempts) || 0,
    network: record.network || null,
    txid: record.txid || null,
    createdAt: record.createdAt || null,
    updatedAt: record.updatedAt || null,
    manualSentAt: record.manualSentAt || null,
    duplicateItemWarning: Boolean(duplicateItemWarning),
  };
}

// GET  /api/admin/manual-payments[?status=pending|blocked|sent|manual_sent]
//      ADMIN_SECRET only. Default: pending + blocked (what still needs
//      paying). Returns address + amount + kind + item + key per record.
// POST /api/admin/manual-payments {idempotencyKey, txid, amount}
//      Mark manual_sent after paying manually from the receiving (WRP)
//      wallet. Exact amount + 64-hex txid; pending/blocked only;
//      sent/manual_sent idempotent for the same txid, conflict otherwise.
//      Runs under the same distributed payout lock as automatic payouts.
function makeManualPaymentsHandler(config, depsOverride) {
  const app = (config && config.app) || 'FoundIt';
  return async (req, res) => {
    const ctx = depsOf(depsOverride);
    const { d, env, store } = ctx;
    if (!['GET', 'POST'].includes(req.method)) return ctx.json(res, 405, { error: 'GET or POST only' });
    if (rateLimited(req, 'admin-manual-payments', 30, 60000)) return tooMany(res);
    if (req.method === 'POST' && bodyRejected(req, res)) return undefined;
    if (!adminOk(req, env)) {
      return ctx.json(res, 403, { error: 'Manual-pay queue requires the admin secret.' });
    }
    try {
      if (!store.configured) {
        return ctx.json(res, 503, { ok: false, code: 'store_not_configured',
          error: 'Server store is not configured; the manual-pay queue is unavailable. Nothing was marked.' });
      }
      if (req.method === 'GET') {
        const q = queryOf(req);
        const statuses = q.status ? [String(q.status)] : ['pending', 'blocked'];
        if (!statuses.every(st => ['pending', 'blocked', 'sent', 'manual_sent'].includes(st))) {
          return ctx.json(res, 400, { error: 'status must be pending, blocked, sent or manual_sent.' });
        }
        let records = [];
        for (const st of statuses) {
          records = records.concat(await listQueueByStatus(store, st, MAX_MANUAL_LIST));
        }
        records = records.slice(0, MAX_MANUAL_LIST);
        // Orphan-key caution: more than one live record for the same
        // kind+item (e.g. an old admin-payout key beside the canonical
        // reward-<tagCode> key) must be reconciled before paying either.
        const liveCounts = {};
        for (const r of records) {
          if (TERMINAL_QUEUE_STATUSES.includes(r.status)) continue;
          const k = `${r.kind}|${r.itemId}`;
          liveCounts[k] = (liveCounts[k] || 0) + 1;
        }
        const payments = [];
        for (const r of records) {
          const address = r.payoutAddress || await getPayoutAddress(store, r.uid);
          payments.push(manualQueueView(r, address,
            liveCounts[`${r.kind}|${r.itemId}`] > 1));
        }
        return ctx.json(res, 200, { ok: true, app, network: store.network,
          count: payments.length, payments });
      }
      const body = req.body || {};
      const idempotencyKey = String(body.idempotencyKey || '');
      const txid = String(body.txid || '').trim().toLowerCase();
      const amount = Number(body.amount);
      if (!/^[A-Za-z0-9:_-]{8,96}$/.test(idempotencyKey)) {
        return ctx.json(res, 400, { error: 'idempotencyKey required (8-96 chars: letters, digits, : _ -).' });
      }
      if (!/^[0-9a-f]{64}$/.test(txid)) {
        return ctx.json(res, 400, { error: 'txid must be the 64-character hex transaction hash from the manual payment.' });
      }
      if (!Number.isFinite(amount) || amount <= 0 ||
          Math.abs(amount * 1e7 - Math.round(amount * 1e7)) > 1e-6) {
        return ctx.json(res, 400, { error: 'amount must be a positive Pi amount (7dp) exactly matching the queued payout.' });
      }
      return await withStoreLock(store, 'payout', async () => {
        const marked = await markQueueManualSent(store,
          { id: idempotencyKey, txid, amount });
        const record = marked.record;
        if (!marked.alreadyTerminal) {
          // Reflect paid-manual on the tag/report so owner + finder see
          // the final state without another confirm. Best-effort: the
          // queue record above is the source of truth.
          if (record.kind === 'reward_payout' && record.itemId) {
            try {
              const tagKey = store.key('tag', String(record.itemId).toUpperCase());
              const tag = await store.getJSON(tagKey);
              if (tag && !tag.deletedAt && tag.status !== 'rewarded') {
                const at = new Date(ctx.now()).toISOString();
                tag.status = 'rewarded';
                tag.rewardStatus = 'reward_paid_manual';
                tag.rewardCode = null;
                tag.updatedAt = at;
                await store.setJSON(tagKey, tag);
                const reportId = tag.latestReportId ||
                  (tag.foundReport && tag.foundReport.reportId);
                if (reportId) {
                  const reportKey = store.key('report', reportId);
                  const report = await store.getJSON(reportKey);
                  if (report && report.status !== 'rewarded') {
                    report.status = 'rewarded';
                    report.updatedAt = at;
                    await store.setJSON(reportKey, report);
                  }
                }
              }
            } catch (e) { /* queue record already terminal */ }
          }
          await emitAdminAlert('manual_payout_sent', {
            app, amount: record.amount, paymentId: record.paymentId,
            code: 'manual_payout_sent', network: record.network || store.network,
            kind: record.kind,
          }, d.alertDeps || { env }).catch(() => {});
        }
        return ctx.json(res, 200, { ok: true, manualSent: true,
          alreadySent: marked.alreadyTerminal,
          status: record.status, idempotencyKey: record.id,
          kind: record.kind, amount: record.amount,
          itemId: record.itemId, txid: record.txid,
          manualSentAt: record.manualSentAt || record.sentAt || null,
          queue: publicQueueRecord(record),
          note: marked.alreadyTerminal
            ? 'Already sent with this txid; nothing changed and it cannot be paid twice.'
            : 'Marked paid manually. Automatic payout retries for this key are now locked.' });
      });
    } catch (e) {
      return ctx.json(res, e.status || 500, { ok: false, manualSent: false,
        error: e.message, code: e.code || undefined });
    }
  };
}

module.exports = {
  makePayoutAddressHandler, makeManualPaymentsHandler, manualQueueView,
  maskAddress, MAX_MANUAL_LIST,
};
