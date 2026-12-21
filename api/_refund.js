'use strict';
// Automatic refund-on-delete (Isaac, 21 Dec 2026): deleting a funded,
// unclaimed item approves its own refund. After verifying the signed-in
// user really made the original completed User-to-App payment for this
// item, the server immediately pays it back as an App-to-User payout from
// the outgoing app wallet — no manual operator approval, no Pi dashboard
// step. Idempotency key is derived from the original paymentId, so the
// delete-time attempt and any "Approve automatic refund" retry can never
// double-pay. If the outgoing wallet is not yet approved/funded/configured,
// nothing is created and the refund stays pending with the exact blocker;
// the approval button retries the same automatic payout once it is ready.
// When the Upstash store is configured the refund is also queued durably
// (api/_store.js) under the same idempotency key with status/attempts/
// blocker code; without it, behaviour is logs-only and stored:false. The
// recipient uid stays server-only in the queue record.
const { createStore, publicQueueRecord, enqueueQueueRecord, updateQueueRecord, withStoreLock,
  getPayoutAddress, setPayoutAddress } = require('./_store');
const L = require('../logic');
const { rateLimited, tooMany, bodyRejected } = require('./_pi');
function normaliseNetwork(payment, store) {
  const raw = String((payment && payment.network) || '').toLowerCase();
  if (raw.includes('testnet')) return 'testnet';
  if (raw.includes('mainnet')) return 'mainnet';
  return store.network;
}
function makeRefundHandler(config, depsOverride) {
  const { emitAdminAlert } = require('./_admin');
  return async (req, res) => {
    const { pi, json } = (depsOverride && depsOverride.piJson) || require('./_pi');
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    if (rateLimited(req, 'refund-request', 30, 60000)) return tooMany(res);
    if (bodyRejected(req, res)) return undefined;
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token || token.length > 4096) return json(res, 401, { error: 'Missing Pi access token' });
    const { itemId, paymentId, amount } = req.body || {};
    // paymentId goes into a Pi API path with the server key: strict shape
    // only (no path/query injection), always encoded below.
    if (!paymentId || !/^[A-Za-z0-9_-]{1,128}$/.test(String(paymentId))) {
      return json(res, 400, { error: 'valid paymentId required' });
    }
    if (itemId !== undefined && String(itemId).length > 96) {
      return json(res, 400, { error: 'valid itemId required' });
    }
    if (amount !== undefined && !Number.isFinite(Number(amount))) {
      return json(res, 400, { error: 'valid amount required' });
    }
    // Optional voluntary PUBLIC payout address for manual refund while Pi
    // outgoing approval is blocked. Private/admin only; seed/malformed
    // values are rejected and never stored or echoed.
    const payoutAddress = (req.body || {}).payoutAddress
      ? String(req.body.payoutAddress).trim() : null;
    if (L.payoutAddressError(payoutAddress)) {
      return json(res, 400, { error: L.payoutAddressError(payoutAddress), code: 'invalid_payout_address' });
    }
    try {
      const me = await pi('/me', { method: 'GET', token });
      const payment = await pi(`/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
      if (payment.direction !== 'user_to_app') return json(res, 400, { error: 'Not a user-to-app payment' });
      if (payment.user_uid !== me.uid) return json(res, 403, { error: 'Payment belongs to a different user' });
      if (!payment.metadata || payment.metadata.kind !== config.fundingKind)
        return json(res, 400, { error: `Payment is not a ${config.fundingKind} payment for this app` });
      if (itemId && payment.metadata[config.metadataField] && String(payment.metadata[config.metadataField]) !== String(itemId))
        return json(res, 400, { error: 'Payment does not match this item' });
      if (payment.status && (payment.status.cancelled || payment.status.user_cancelled))
        return json(res, 400, { error: 'Original payment was cancelled' });
      if (!(payment.status && payment.status.developer_completed && payment.status.transaction_verified && payment.transaction && payment.transaction.txid))
        return json(res, 400, { error: 'Original payment is not completed/verified yet' });
      if (amount !== undefined && Math.abs(Number(amount) - Number(payment.amount)) > 0.0001)
        return json(res, 400, { error: 'Refund amount must equal the original funded amount' });
      const refundAmount = Number(payment.amount);
      const alertDeps = (depsOverride && depsOverride.alertDeps) || {
        env: (depsOverride && depsOverride.env) ||
          (depsOverride && depsOverride.payoutDeps && depsOverride.payoutDeps.env) || process.env,
      };
      const alert = (event, extra) => emitAdminAlert(event, Object.assign({
        app: config.app, amount: refundAmount, paymentId,
        network: payment.network || null, kind: config.payoutKind,
      }, extra || {}), alertDeps).catch(() => {});
      const idempotencyKey = ('refund-' + String(paymentId)).replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 64);
      const env = (depsOverride && depsOverride.env) ||
        (depsOverride && depsOverride.payoutDeps && depsOverride.payoutDeps.env) || process.env;
      const store = (depsOverride && depsOverride.store) || createStore({ env });
      const network = normaliseNetwork(payment, store);
      // Cross-instance payout lock: enqueue -> guard -> execute -> final
      // queue update is one critical section (see _store.withStoreLock).
      return await withStoreLock(store, 'payout', async () => {
      let queued = { stored: false, record: null, code: 'store_not_configured' };
      if (store.configured) {
        // Cross-device guard: a finder report stored from another device
        // must never be orphaned by a delete-refund.
        const tagCode = String(itemId || payment.metadata[config.metadataField] || '');
        const tagRecord = tagCode
          ? await store.getJSON(store.key('tag', tagCode.toUpperCase())).catch(() => null) : null;
        if (tagRecord && String(tagRecord.ownerUid || '') === String(me.uid) &&
            tagRecord.foundReport && tagRecord.status !== 'rewarded') {
          return json(res, 409, { ok: false, verifiedPayment: true, stored: queued.stored,
            refundSent: false, code: 'finder_report_exists', paymentId,
            error: 'A finder has already reported this tag, so it cannot be delete-refunded. Confirm handover to release the finder reward instead.' });
        }
      }
      try {
        if (payoutAddress && store.configured) {
          await setPayoutAddress(store, me.uid, payoutAddress).catch(() => {});
        }
        queued = await enqueueQueueRecord(store, {
          id: idempotencyKey, kind: 'refund', amount: refundAmount,
          itemId: String(itemId || payment.metadata[config.metadataField] || paymentId),
          tagCode: String(itemId || payment.metadata[config.metadataField] || paymentId),
          paymentId: String(paymentId), network, uid: String(me.uid),
          payoutAddress: payoutAddress || await getPayoutAddress(store, me.uid),
        });
      } catch (e) {
        if (e.code === 'queue_idempotency_conflict') throw e;
        queued = { stored: false, record: null, code: e.code || 'store_unavailable' };
      }
      if (queued.record && queued.record.status === 'manual_sent') {
        // Paid manually from the receiving (WRP) wallet: terminal, the
        // automatic refund must never execute again for this payment.
        return json(res, 200, { ok: true, verifiedPayment: true, stored: true, refundSent: true,
          alreadySent: true, paidManual: true, refundStatus: 'refund_paid_manual', paymentId,
          txid: queued.record.txid, amount: refundAmount,
          network: queued.record.network || network,
          queue: publicQueueRecord(queued.record),
          note: 'Refund was paid manually; it cannot be sent twice.' });
      }
      if (queued.record && queued.record.status === 'sent') {
        return json(res, 200, { ok: true, verifiedPayment: true, stored: true, refundSent: true,
          alreadySent: true, refundStatus: 'refund_sent_automatic', paymentId,
          refundPaymentId: queued.record.payoutPaymentId, txid: queued.record.txid,
          amount: refundAmount, network: queued.record.network || network,
          queue: publicQueueRecord(queued.record),
          note: 'Refund was already sent automatically; it cannot be sent twice.' });
      }
      await alert('refund_requested', { code: 'verified_original_payment' });
      if (queued.stored) {
        await updateQueueRecord(store, idempotencyKey, { status: 'pending', code: null },
          { incrementAttempt: true }).catch(() => {});
      }
      try {
        const execute = (depsOverride && depsOverride.executePayout) ||
          require('./_a2u').executePayoutSerialized;
        const deps = (depsOverride && depsOverride.payoutDeps) || {
          pi, stellar: require('@stellar/stellar-sdk'), env: process.env,
        };
        const result = await execute({
          config: { itemField: config.itemField, kind: config.payoutKind, memoLabel: config.memoLabel },
          deps,
          input: { itemId: String(itemId || paymentId), amount: refundAmount, uid: String(me.uid), idempotencyKey, kind: `${config.payoutKind}_refund` },
        });
        let queueRecord = null;
        if (queued.stored) {
          const updated = await updateQueueRecord(store, idempotencyKey, {
            status: 'sent', code: 'refund_sent_automatic',
            payoutPaymentId: result.paymentId, txid: result.txid,
            network: result.network || network,
          }).catch(() => null);
          queueRecord = updated && updated.record;
        }
        await alert('refund_sent', { refundPaymentId: result.paymentId,
          network: result.network || network, code: 'refund_sent_automatic' });
        return json(res, 200, { ok: true, verifiedPayment: true, stored: queued.stored, refundSent: true,
          refundStatus: 'refund_sent_automatic', paymentId, refundPaymentId: result.paymentId,
          txid: result.txid, amount: refundAmount, network: result.network || network,
          queue: publicQueueRecord(queueRecord),
          note: 'Refund approved and sent automatically as an App-to-User payout.' });
      } catch (e) {
        let queueRecord = null;
        if (queued.stored) {
          const updated = await updateQueueRecord(store, idempotencyKey, {
            status: 'blocked', code: e.code || 'automatic_refund_blocked',
            payoutPaymentId: (e.extra && e.extra.paymentId) || null,
            txid: (e.extra && e.extra.txid) || null,
          }).catch(() => null);
          queueRecord = updated && updated.record;
        }
        await alert('refund_pending', { code: e.code || 'automatic_refund_blocked' });
        return json(res, 202, { ok: true, verifiedPayment: true, stored: queued.stored, refundSent: false,
          refundStatus: 'requested_pending_operator_payout', paymentId, amount: refundAmount,
          network, code: e.code || 'automatic_refund_blocked',
          queue: publicQueueRecord(queueRecord),
          note: `Automatic refund approved but not sent yet: ${e.message} Tap "Approve automatic refund" to retry once the outgoing wallet is ready; retrying can never double-pay.` });
      }
      });
    } catch (e) {
      return json(res, e.status || 500, { ok: false, refundSent: false,
        error: e.message, code: e.code || undefined });
    }
  };
}
module.exports = { makeRefundHandler };
