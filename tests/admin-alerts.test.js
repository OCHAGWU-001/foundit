'use strict';
// Admin alerts/status tests: fake Pi/Horizon/webhook only. No network,
// no real seed/secret, no payment is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { emitAdminAlert, sanitizeAlert, makeAdminStatusHandler } = require('../api/_admin');
const { makeRefundHandler } = require('../api/_refund');
const { makePayoutHandler } = require('../api/_a2u');

function mockRes() {
  return { statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader() { return this; },
    end(s) { this.body = JSON.parse(s); } };
}
const json = (res, c, b) => { res.statusCode = c; res.body = b; };

test('alert payload is allowlisted: no uid/wallet/seed/token can leak', async () => {
  const lines = [];
  const r = await emitAdminAlert('refund_pending', {
    app: 'TestApp', amount: 0.105, paymentId: 'pay-1', code: 'outgoing_wallet_not_funded',
    network: 'mainnet', kind: 'test_refund',
    uid: 'uid-secret', wallet: 'GADDRESS', seed: 'SSEED', token: 'tok', apiKey: 'key',
  }, { env: {}, logger: { log: s => lines.push(s) }, now: () => Date.UTC(2026, 11, 21, 11, 0, 0) });
  assert.equal(r.webhookConfigured, false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^PI_ADMIN_ALERT \{/);
  const payload = JSON.parse(lines[0].slice('PI_ADMIN_ALERT '.length));
  assert.deepEqual(Object.keys(payload).sort(),
    ['amount', 'app', 'code', 'event', 'kind', 'network', 'paymentId', 'refundPaymentId', 'timestamp', 'type']);
  assert.equal(payload.event, 'refund_pending');
  assert.equal(payload.amount, 0.105);
  assert.equal(payload.timestamp, '2026-12-21T11:00:00.000Z');
  assert.doesNotMatch(lines[0], /uid-secret|GADDRESS|SSEED|tok|apiKey/);
  assert.equal(sanitizeAlert('x', { amount: 'nope' }).amount, null);
});

test('webhook POSTs same JSON; failure/timeout never throws', async () => {
  const seen = [];
  const ok = await emitAdminAlert('refund_sent', { app: 'TestApp', amount: 1, paymentId: 'p1' }, {
    env: { ADMIN_ALERT_WEBHOOK_URL: 'https://example.invalid/hook' },
    logger: { log() {} },
    fetch: async (url, opts) => { seen.push({ url, opts }); return { ok: true, status: 200 }; },
  });
  assert.equal(ok.webhookConfigured, true);
  assert.equal(ok.webhookDelivered, true);
  assert.equal(JSON.parse(seen[0].opts.body).event, 'refund_sent');
  const failed = await emitAdminAlert('refund_sent', { app: 'TestApp' }, {
    env: { ADMIN_ALERT_WEBHOOK_URL: 'https://example.invalid/hook' },
    logger: { log() {} },
    fetch: async () => { throw new Error('webhook down'); },
  });
  assert.equal(failed.webhookDelivered, false);
  const hung = await emitAdminAlert('refund_sent', { app: 'TestApp' }, {
    env: { ADMIN_ALERT_WEBHOOK_URL: 'https://example.invalid/hook' },
    logger: { log() {} }, webhookTimeoutMs: 20,
    fetch: (url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  assert.equal(hung.webhookDelivered, false);
  const insecure = await emitAdminAlert('refund_sent', { app: 'TestApp' }, {
    env: { ADMIN_ALERT_WEBHOOK_URL: 'http://example.invalid/hook' },
    logger: { log() {} },
    fetch: async () => { throw new Error('must not be called'); },
  });
  assert.equal(insecure.webhookDelivered, false);
});

const goodPayment = { identifier: 'pay-1', user_uid: 'uid-1', amount: 10.5, direction: 'user_to_app',
  network: 'Pi Mainnet', metadata: { kind: 'funding', itemId: 'ITEM1' },
  status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
  transaction: { txid: 'tx-1' } };
function refundHandler(executePayout, alerts) {
  return makeRefundHandler(
    { app: 'TestApp', fundingKind: 'funding', metadataField: 'itemId', itemField: 'itemId',
      payoutKind: 'test_payout', memoLabel: 'Test refund' },
    { piJson: { pi: async p => p === '/me' ? { uid: 'uid-1' } : goodPayment, json },
      executePayout, payoutDeps: {},
      alertDeps: { env: {}, logger: { log: s => alerts.push(JSON.parse(s.slice(15))) } } });
}
test('refund pending emits refund_requested + refund_pending alerts, result unchanged', async () => {
  const alerts = [];
  const handler = refundHandler(async () => {
    throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' });
  }, alerts);
  const res = mockRes();
  await handler({ method: 'POST', headers: { authorization: 'Bearer x' },
    body: { itemId: 'ITEM1', paymentId: 'pay-1', amount: 10.5 } }, res);
  assert.equal(res.statusCode, 202);
  assert.deepEqual(alerts.map(a => a.event), ['refund_requested', 'refund_pending']);
  assert.equal(alerts[1].code, 'outgoing_wallet_not_funded');
  assert.equal(alerts[1].app, 'TestApp');
  assert.doesNotMatch(JSON.stringify(alerts), /uid-1/);
});
test('refund sent emits refund_sent alert with refund payment id', async () => {
  const alerts = [];
  const handler = refundHandler(async () => ({ paymentId: 'refund-1', txid: 'tx-2', network: 'mainnet' }), alerts);
  const res = mockRes();
  await handler({ method: 'POST', headers: { authorization: 'Bearer x' },
    body: { itemId: 'ITEM1', paymentId: 'pay-1', amount: 10.5 } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(alerts.map(a => a.event), ['refund_requested', 'refund_sent']);
  assert.equal(alerts[1].refundPaymentId, 'refund-1');
});

test('direct payout failure emits payout_pending alert', async () => {
  const alerts = [];
  const handler = makePayoutHandler(
    { app: 'TestApp', itemField: 'itemId', kind: 'test_payout', memoLabel: 'Test' },
    { pi: async () => { throw new Error('unused'); }, stellar: {},
      env: { ADMIN_SECRET: 'adm' },
      alertDeps: { env: {}, logger: { log: s => alerts.push(JSON.parse(s.slice(15))) } } });
  const res = mockRes();
  await handler({ method: 'POST', headers: { 'x-admin-secret': 'adm' },
    body: { itemId: 'i1', amount: 0.1, uid: 'uid-1', idempotencyKey: 'payout-i1-uid1' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].event, 'payout_pending');
  assert.equal(alerts[0].code, 'outgoing_wallet_not_configured');
  assert.doesNotMatch(JSON.stringify(alerts), /uid-1/);
});

const FROM = 'GOUTGOINGWALLETAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
function statusHandler(env, piImpl) {
  return makeAdminStatusHandler({ app: 'TestApp' }, {
    piJson: { pi: piImpl || (async () => ({ incomplete_server_payments: [
      { identifier: 'a2u-1', amount: 0.105, direction: 'app_to_user', network: 'Pi Mainnet',
        user_uid: 'uid-secret', from_address: FROM, to_address: 'GRECIPIENT',
        metadata: { kind: 'test_refund' },
        status: { developer_approved: true, transaction_verified: false, developer_completed: false },
        transaction: null },
      { identifier: 'a2u-2', amount: 2, direction: 'app_to_user', metadata: {},
        status: { transaction_verified: true }, transaction: { txid: 'tx-9' } },
    ] })), json },
    env,
    stellar: {
      Keypair: { fromSecret: s => {
        if (s !== 'SFAKESEED') throw new Error('bad seed');
        return { publicKey: () => FROM };
      } },
      Horizon: { Server: class {
        async loadAccount() { return { balances: [{ asset_type: 'native', balance: '7.5' }] }; }
      } },
    },
  });
}
test('admin status: 403 without secret, masked aggregate snapshot with secret', async () => {
  const env = { ADMIN_SECRET: 'adm', PI_API_KEY: 'key', PI_WALLET_SEED: 'SFAKESEED',
    ADMIN_ALERT_WEBHOOK_URL: 'https://example.invalid/hook', VERCEL_ENV: 'production' };
  const handler = statusHandler(env);
  let res = mockRes();
  await handler({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await handler({ method: 'GET', headers: { 'x-admin-secret': 'wrong' } }, res);
  assert.equal(res.statusCode, 403);
  res = mockRes();
  await handler({ method: 'POST', headers: { authorization: 'Bearer adm' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.network, 'mainnet');
  assert.equal(res.body.outgoing.configured, true);
  assert.equal(res.body.outgoing.seedValid, true);
  assert.equal(res.body.outgoing.addressMasked, 'GOUT...AAAA');
  assert.equal(res.body.outgoing.horizonReachable, true);
  assert.equal(res.body.outgoing.balancePi, 7.5);
  assert.equal(res.body.config.alertWebhookConfigured, true);
  assert.equal(res.body.incompleteServerPayments.count, 2);
  assert.equal(res.body.incompleteServerPayments.totalAmountPi, 2.105);
  assert.equal(res.body.incompleteServerPayments.payments[0].paymentId, 'a2u-1');
  assert.doesNotMatch(JSON.stringify(res.body), /SFAKESEED|uid-secret|GRECIPIENT|example\.invalid|"key"/);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(FROM));
});
test('admin status: preview=testnet, unconfigured outgoing + Pi failure stay explicit', async () => {
  const handler = statusHandler(
    { ADMIN_SECRET: 'adm', VERCEL_ENV: 'preview' },
    async () => { throw Object.assign(new Error('pi down'), { code: 'pi_unavailable' }); });
  const res = mockRes();
  await handler({ method: 'GET', headers: { 'x-admin-secret': 'adm' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.network, 'testnet');
  assert.equal(res.body.outgoing.configured, false);
  assert.equal(res.body.outgoing.balancePi, null);
  assert.equal(res.body.outgoing.code, 'outgoing_wallet_not_configured');
  assert.equal(res.body.incompleteServerPayments.count, null);
  assert.equal(res.body.incompleteServerPayments.code, 'pi_unavailable');
});
test('status route file exists and docs name the webhook env + log search', () => {
  const root = path.join(__dirname, '..');
  assert.match(fs.readFileSync(path.join(root, 'api/admin/status.js'), 'utf8'), /makeAdminStatusHandler/);
  for (const f of ['README.md', 'SUBMISSION.md']) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(s, /ADMIN_ALERT_WEBHOOK_URL/);
    assert.match(s, /PI_ADMIN_ALERT/);
    assert.match(s, /\/api\/admin\/status/);
  }
});
