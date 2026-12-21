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
function makeRefundHandler(config, depsOverride) {
  const { emitAdminAlert } = require('./_admin');
  return async (req, res) => {
    const { pi, json } = (depsOverride && depsOverride.piJson) || require('./_pi');
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return json(res, 401, { error: 'Missing Pi access token' });
    const { itemId, paymentId, amount } = req.body || {};
    if (!paymentId) return json(res, 400, { error: 'paymentId required' });
    try {
      const me = await pi('/me', { method: 'GET', token });
      const payment = await pi(`/payments/${paymentId}`, { method: 'GET' });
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
      await alert('refund_requested', { code: 'verified_original_payment' });
      const idempotencyKey = ('refund-' + String(paymentId)).replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 64);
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
        await alert('refund_sent', { refundPaymentId: result.paymentId,
          network: result.network || payment.network || null, code: 'refund_sent_automatic' });
        return json(res, 200, { ok: true, verifiedPayment: true, stored: false, refundSent: true,
          refundStatus: 'refund_sent_automatic', paymentId, refundPaymentId: result.paymentId,
          txid: result.txid, amount: refundAmount, network: result.network || payment.network || null,
          note: 'Refund approved and sent automatically as an App-to-User payout.' });
      } catch (e) {
        await alert('refund_pending', { code: e.code || 'automatic_refund_blocked' });
        return json(res, 202, { ok: true, verifiedPayment: true, stored: false, refundSent: false,
          refundStatus: 'requested_pending_operator_payout', paymentId, amount: refundAmount,
          network: payment.network || null, code: e.code || 'automatic_refund_blocked',
          note: `Automatic refund approved but not sent yet: ${e.message} Tap "Approve automatic refund" to retry once the outgoing wallet is ready; retrying can never double-pay.` });
      }
    } catch (e) { return json(res, e.status || 500, { error: e.message }); }
  };
}
module.exports = { makeRefundHandler };
