'use strict';
// A2U payout engine tests: fake Pi Platform API + fake Stellar/Horizon.
// No network, no real seed, no payment is ever made.
const test = require('node:test');
const assert = require('node:assert');
const { makePayoutHandler } = require('../api/_a2u');

const FROM = 'GOUTGOINGWALLETAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const TO = 'GRECIPIENTWALLETAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const config = { itemField: 'missionId', kind: 'mission_reward', memoLabel: 'Reward' };

function fakeStellar({ balance = '10', submitImpl, loadImpl, feeImpl } = {}) {
  const calls = { signed: 0, submitted: 0, built: null };
  const stellar = {
    Keypair: { fromSecret: (s) => {
      if (s !== 'SFAKESEED') throw new Error('bad seed');
      return { publicKey: () => FROM };
    } },
    Horizon: { Server: class {
      async loadAccount() { if (loadImpl) return loadImpl(); return { balances: [{ asset_type: 'native', balance }] }; }
      async fetchBaseFee() { if (feeImpl) return feeImpl(); return 100000; }
      async submitTransaction(tx) {
        calls.submitted++;
        if (submitImpl) return submitImpl(tx);
        return { hash: 'txhash123' };
      }
    } },
    TransactionBuilder: class {
      constructor(account, opts) { calls.built = { account, opts, ops: [], memo: null }; }
      addOperation(op) { calls.built.ops.push(op); return this; }
      addMemo(m) { calls.built.memo = m; return this; }
      build() { return { sign: () => { calls.signed++; } }; }
    },
    Operation: { payment: (o) => o },
    Asset: { native: () => 'native' },
    Memo: { text: (t) => t },
  };
  return { stellar, calls };
}
function fakePi({ incomplete = [], created, completeImpl } = {}) {
  const calls = [];
  const pi = async (path, opts = {}) => {
    calls.push({ path, opts });
    if (path === '/payments/incomplete_server_payments') return { incomplete_server_payments: incomplete };
    if (path === '/payments') return created || {
      identifier: 'pay_123', direction: 'app_to_user', from_address: FROM,
      to_address: TO, amount: opts.body.payment.amount, user_uid: opts.body.payment.uid,
      metadata: opts.body.payment.metadata, transaction: null,
    };
    if (path.endsWith('/complete')) {
      if (completeImpl) return completeImpl(path, opts);
      return { identifier: 'pay_123', status: { developer_completed: true, transaction_verified: true } };
    }
    if (path.endsWith('/cancel')) return {};
    if (path.startsWith('/payments/')) return { identifier: 'pay_123', transaction: null };
    throw new Error('unexpected ' + path);
  };
  return { pi, calls };
}
function run(handler, body, headers = { 'x-admin-secret': 'adm' }) {
  return new Promise((resolve) => {
    const res = { statusCode: null, body: null,
      status(c) { this.statusCode = c; return this; },
      setHeader() { return this; },
      end(s) { this.body = JSON.parse(s); resolve(this); } };
    handler({ method: 'POST', headers, body }, res);
  });
}
const env = { ADMIN_SECRET: 'adm', PI_WALLET_SEED: 'SFAKESEED', PI_NETWORK: 'testnet' };
const goodBody = { missionId: 'm-1', amount: 0.1, uid: 'uid-1', idempotencyKey: 'payout:m-1:uid-1' };

test('happy path: create -> sign -> submit -> complete', async () => {
  const { stellar, calls } = fakeStellar();
  const { pi, calls: piCalls } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.payoutSent, true);
  assert.equal(res.body.txid, 'txhash123');
  assert.equal(res.body.network, 'testnet');
  assert.equal(calls.signed, 1);
  assert.equal(calls.submitted, 1);
  assert.equal(calls.built.memo, 'pay_123');
  assert.equal(calls.built.ops[0].destination, TO);
  assert.equal(calls.built.ops[0].amount, '0.1');
  assert.equal(calls.built.opts.networkPassphrase, 'Pi Testnet');
  const complete = piCalls.find(c => c.path.endsWith('/complete'));
  assert.deepEqual(complete.opts.body, { txid: 'txhash123' });
});

test('no admin secret -> 403, nothing created', async () => {
  const { stellar } = fakeStellar();
  const { pi, calls } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env });
  const res = await run(h, goodBody, {});
  assert.equal(res.statusCode, 403);
  assert.equal(calls.length, 0);
});

test('missing idempotency key -> 400 (double-pay guard)', async () => {
  const { stellar } = fakeStellar();
  const { pi } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env });
  const res = await run(h, { missionId: 'm-1', amount: 0.1, uid: 'uid-1' });
  assert.equal(res.statusCode, 400);
});

test('seed not configured -> 503 blocker, no payment created', async () => {
  const { stellar } = fakeStellar();
  const { pi, calls } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env: { ADMIN_SECRET: 'adm' } });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'outgoing_wallet_not_configured');
  assert.equal(calls.length, 0);
});

test('insufficient outgoing balance -> 503, no payment created', async () => {
  const { stellar } = fakeStellar({ balance: '0.05' });
  const { pi, calls } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'outgoing_wallet_insufficient_balance');
  assert.equal(calls.length, 0);
});

test('sender mismatch (outgoing not approved) -> refuse to sign', async () => {
  const { stellar, calls } = fakeStellar();
  const { pi } = fakePi({ created: {
    identifier: 'pay_9', direction: 'app_to_user', from_address: 'GSOMEONEELSE',
    to_address: TO, amount: 0.1, user_uid: 'uid-1', metadata: {}, transaction: null } });
  const h = makePayoutHandler(config, { pi, stellar, env });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'outgoing_wallet_mismatch');
  assert.equal(calls.signed, 0);
  assert.equal(calls.submitted, 0);
});

test('idempotent resume: existing incomplete payment is finished, not duplicated', async () => {
  const { stellar, calls } = fakeStellar();
  const existing = { identifier: 'pay_old', direction: 'app_to_user', from_address: FROM,
    to_address: TO, amount: 0.1, user_uid: 'uid-1',
    metadata: { idempotencyKey: 'payout:m-1:uid-1' }, transaction: { txid: 'txalready' } };
  const { pi, calls: piCalls } = fakePi({ incomplete: [existing] });
  const h = makePayoutHandler(config, { pi, stellar, env });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.paymentId, 'pay_old');
  assert.equal(res.body.txid, 'txalready');
  assert.equal(calls.submitted, 0); // already on chain: complete only
  assert.equal(piCalls.filter(c => c.path === '/payments').length, 0);
});

test('completion failure reports submitted txid for safe resume', async () => {
  const { stellar } = fakeStellar();
  const { pi } = fakePi({ completeImpl: () => { throw Object.assign(new Error('pi down'), { status: 500 }); } });
  const h = makePayoutHandler(config, { pi, stellar, env });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'payout_submitted_completion_pending');
  assert.equal(res.body.txid, 'txhash123');
});

test('amount above cap -> 400', async () => {
  const { stellar } = fakeStellar();
  const { pi } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env });
  const res = await run(h, { ...goodBody, amount: 5000 });
  assert.equal(res.statusCode, 400);
});


// --- Horizon timeouts: a hanging blockchain call must return a clear
// blocker, never hang the refund/payout request (21 Dec 2026 hang). ---
test('Horizon loadAccount hang -> 504 outgoing_wallet_horizon_timeout, nothing created', async () => {
  const { stellar } = fakeStellar({ loadImpl: () => new Promise(() => {}) });
  const { pi, calls } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env, horizonTimeoutMs: 20 });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 504);
  assert.equal(res.body.code, 'outgoing_wallet_horizon_timeout');
  assert.equal(res.body.payoutSent, false);
  assert.equal(calls.length, 0);
});

test('Horizon submitTransaction hang -> 504 payout_submit_timeout, resumable same key', async () => {
  const { stellar, calls } = fakeStellar({ submitImpl: () => new Promise(() => {}) });
  const { pi } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env, horizonTimeoutMs: 20 });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 504);
  assert.equal(res.body.code, 'payout_submit_timeout');
  assert.equal(res.body.paymentId, 'pay_123');
  assert.equal(calls.signed, 1);
  assert.equal(calls.submitted, 1);
});

test('Horizon fetchBaseFee hang -> falls back to 0.01 Pi fee and still pays', async () => {
  const { stellar } = fakeStellar({ feeImpl: () => new Promise(() => {}) });
  const { pi } = fakePi();
  const h = makePayoutHandler(config, { pi, stellar, env, horizonTimeoutMs: 20 });
  const res = await run(h, goodBody);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.payoutSent, true);
});
