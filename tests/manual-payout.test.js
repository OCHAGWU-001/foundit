'use strict';
// Manual-paid marking + voluntary public payout address tests: fake
// Upstash Redis REST + fake Pi only. No network, no real address/seed/
// secret, no payment is ever made. Addresses below are synthetic StrKeys
// (zero account + bytes 1..32) with valid checksums.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('../logic');
const {
  createStore, publicQueueRecord, enqueueQueueRecord, updateQueueRecord,
  queueCounts, getQueueRecord,
} = require('../api/_store');
const { makePayoutAddressHandler, makeManualPaymentsHandler } = require('../api/_manual');
const {
  makeTagsHandler, makeFoundReportsHandler, makeConfirmHandoverHandler, makeOwnRefundsHandler,
} = require('../api/_records');
const { makeRefundHandler } = require('../api/_refund');
const { makePayoutHandler } = require('../api/_a2u');
const { makeAdminStatusHandler, sanitizeAlert } = require('../api/_admin');

const ADDR = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const ADDR2 = 'GAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQTCQKRMFYYDENBWHA5DYPSABOV';
const TXID = 'a'.repeat(64);
const TXID2 = 'b'.repeat(64);
const json = (res, c, b) => { res.statusCode = c; res.body = b; };
function mockRes() {
  return { statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader() { return this; },
    end(s) { this.body = JSON.parse(s); } };
}
function fakeRedis() {
  const kv = new Map(); const sets = new Map();
  function run(cmd) {
    const [name, ...args] = cmd.map(String);
    switch (name.toUpperCase()) {
      case 'GET': return kv.has(args[0]) ? kv.get(args[0]) : null;
      case 'SET': {
        if (args.includes('NX') && kv.has(args[0])) return null;
        kv.set(args[0], args[1]); return 'OK';
      }
      case 'MGET': return args.map(k => (kv.has(k) ? kv.get(k) : null));
      case 'SADD': {
        if (!sets.has(args[0])) sets.set(args[0], new Set());
        args.slice(1).forEach(m => sets.get(args[0]).add(m));
        return args.length - 1;
      }
      case 'SREM': {
        const set = sets.get(args[0]); let n = 0;
        if (set) args.slice(1).forEach(m => { if (set.delete(m)) n++; });
        return n;
      }
      case 'SSCAN': return ['0', [...(sets.get(args[0]) || [])]];
      case 'SCARD': return (sets.get(args[0]) || new Set()).size;
      case 'DEL': { const had = kv.delete(args[0]); return had ? 1 : 0; }
      case 'EVAL': {
        const key = args[2]; const token = args[3];
        if (kv.get(key) === token) { kv.delete(key); return 1; }
        return 0;
      }
      default: throw new Error('unknown command ' + name);
    }
  }
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const data = String(url).endsWith('/pipeline')
      ? body.map(cmd => ({ result: run(cmd) }))
      : { result: run(body) };
    return { ok: true, status: 200, json: async () => data };
  };
  return { kv, sets, fetchImpl };
}
function makeStore(redis) {
  return createStore({
    env: { UPSTASH_REDIS_REST_URL: 'https://fake.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'test-token', VERCEL_ENV: 'production' },
    fetch: redis.fetchImpl,
  });
}
const fundingPayment = {
  identifier: 'pay-1', user_uid: 'uid-owner', amount: 3.15, direction: 'user_to_app',
  network: 'Pi Mainnet', metadata: { kind: 'reward_escrow', tagCode: 'FI-ABC234' },
  status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
  transaction: { txid: 'tx-1' },
};
function fakePi() {
  return async (p, opts = {}) => {
    if (p === '/me') {
      if (opts.token === 'token-owner') return { uid: 'uid-owner', username: 'ownername' };
      if (opts.token === 'token-finder') return { uid: 'uid-finder', username: 'findername' };
      throw Object.assign(new Error('bad token'), { status: 401 });
    }
    if (p.startsWith('/payments/')) return fundingPayment;
    throw new Error('unexpected ' + p);
  };
}
const ownerReq = (method, body) => ({ method, headers: { authorization: 'Bearer token-owner' }, body });
const finderReq = (method, body) => ({ method, headers: { authorization: 'Bearer token-finder' }, body });
const adminReq = (method, body, secret) => ({
  method, headers: { 'x-admin-secret': secret === undefined ? 'adm' : secret }, body,
});
const alertCapture = () => {
  const lines = [];
  return { lines, deps: { env: {}, logger: { log: s => lines.push(s) } } };
};

test('validation: strict G address + checksum; seed/muxed/malformed rejected, never echoed', () => {
  assert.equal(L.isValidPayoutAddress(ADDR), true);
  assert.equal(L.isValidPayoutAddress(ADDR2), true);
  assert.equal(L.isValidPayoutAddress(' ' + ADDR + ' '), true);
  assert.equal(L.isValidPayoutAddress('S' + ADDR.slice(1)), false); // seed shape
  assert.equal(L.isValidPayoutAddress('M' + ADDR.slice(1)), false); // muxed
  assert.equal(L.isValidPayoutAddress(ADDR.toLowerCase()), false);
  assert.equal(L.isValidPayoutAddress(ADDR.slice(0, 55)), false);
  assert.equal(L.isValidPayoutAddress(ADDR + 'A'), false);
  assert.equal(L.isValidPayoutAddress(ADDR.slice(0, 55) + 'A'), false); // checksum
  assert.equal(L.isValidPayoutAddress('G' + '1'.repeat(55)), false); // not base32
  assert.equal(L.isValidPayoutAddress(''), false);
  assert.equal(L.isValidPayoutAddress(null), false);
  assert.equal(L.payoutAddressError(''), null);
  assert.equal(L.payoutAddressError(undefined), null);
  assert.equal(L.payoutAddressError(ADDR), null);
  const err = L.payoutAddressError('S' + 'A'.repeat(55));
  assert.match(err, /NEVER your seed/);
  assert.doesNotMatch(err, /SAAA/);
});

test('payout-address endpoint: auth, masked response, queue/report refresh, clear', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  await enqueueQueueRecord(store, { id: 'refund-pay-9', kind: 'refund', amount: 2,
    itemId: 'FI-ABC234', uid: 'uid-owner', network: 'mainnet' });
  await updateQueueRecord(store, 'refund-pay-9', { status: 'blocked', code: 'x' });
  const handler = makePayoutAddressHandler({ piJson: { pi: fakePi(), json }, store, env: {} });

  let r = mockRes();
  await handler({ method: 'POST', headers: {}, body: { payoutAddress: ADDR } }, r);
  assert.equal(r.statusCode, 401);

  r = mockRes();
  await handler(ownerReq('POST', { payoutAddress: 'S' + 'A'.repeat(55) }), r);
  assert.equal(r.statusCode, 400);
  assert.doesNotMatch(JSON.stringify(r.body), /SAAA/);
  assert.doesNotMatch([...redis.kv.values()].join(' '), /SAAA/);

  r = mockRes();
  await handler(ownerReq('POST', { payoutAddress: ADDR, uid: 'uid-finder' }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.payoutAddressSet, true);
  assert.equal(r.body.payoutAddressMasked, 'GAAA...AWHF');
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR));
  assert.equal(r.body.queueUpdated, 1); // blocked queue record refreshed
  const queued = await getQueueRecord(store, 'refund-pay-9');
  assert.equal(queued.payoutAddress, ADDR);
  assert.equal(queued.uid, 'uid-owner'); // body uid ignored, /me uid used
  for (const key of [...redis.kv.keys(), ...redis.sets.keys()]) {
    assert.doesNotMatch(key, /uid-owner/);
    assert.doesNotMatch(key, new RegExp(ADDR));
  }
  // publicQueueRecord strips address + uid, exposes paidManual flag only.
  const pub = publicQueueRecord({ ...queued, status: 'manual_sent' });
  assert.equal(pub.paidManual, true);
  assert.doesNotMatch(JSON.stringify(pub), new RegExp(ADDR + '|uid-owner'));

  r = mockRes();
  await handler(ownerReq('POST', { action: 'clear' }), r);
  assert.equal(r.body.payoutAddressSet, false);
  assert.equal((await getQueueRecord(store, 'refund-pay-9')).payoutAddress, null);

  const off = makePayoutAddressHandler({
    piJson: { pi: fakePi(), json }, store: createStore({ env: {} }), env: {} });
  r = mockRes();
  await off(ownerReq('POST', { payoutAddress: ADDR }), r);
  assert.equal(r.statusCode, 202);
  assert.equal(r.body.stored, false);
});

async function seedTagAndReport(store, reportBody) {
  const tags = makeTagsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  let r = mockRes();
  await tags(ownerReq('POST', { id: 't-1', code: 'FI-ABC234', itemType: 'Bag / luggage',
    label: 'Blue travel backpack', reward: 3, paymentId: 'pay-1' }), r);
  assert.equal(r.statusCode, 201);
  const reports = makeFoundReportsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  r = mockRes();
  await reports(finderReq('POST', Object.assign({ code: 'FI-ABC234', city: 'Lagos',
    message: 'Found your bag at the airport taxi rank. Safe at the staff desk.' },
    reportBody || {})), r);
  return { reports, res: r };
}

test('finder address: private in report, stripped from owner/public/finder views', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  const { reports, res } = await seedTagAndReport(store, { payoutAddress: ADDR });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.report.payoutAddressSet, true);
  assert.doesNotMatch(JSON.stringify(res.body), new RegExp(ADDR + '|uid-finder'));

  let r = mockRes();
  await reports(ownerReq('GET'), r);
  assert.equal(r.body.reports[0].city, 'Lagos');
  assert.equal('payoutAddressSet' in r.body.reports[0], false);
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR + '|uid-finder|findername'));

  const tags = makeTagsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  r = mockRes();
  await tags(ownerReq('GET'), r);
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR + '|uid-finder'));
  r = mockRes();
  await tags({ method: 'GET', headers: {}, url: '/api/tags?code=FI-ABC234' }, r);
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR + '|uid-finder'));

  // Seed-shaped address on a report is rejected outright.
  const redis2 = fakeRedis(); const store2 = makeStore(redis2);
  const bad = await seedTagAndReport(store2, { payoutAddress: 'S' + 'B'.repeat(55) });
  assert.equal(bad.res.statusCode, 400);
  assert.doesNotMatch([...redis2.kv.values()].join(' '), /SBBB/);
});

test('admin manual queue: secret-only list with address, no uid; duplicate warning', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  await enqueueQueueRecord(store, { id: 'reward-FI-ABC234', kind: 'reward_payout',
    amount: 3, itemId: 'FI-ABC234', tagCode: 'FI-ABC234', uid: 'uid-finder',
    payoutAddress: ADDR, network: 'mainnet' });
  await enqueueQueueRecord(store, { id: 'reward-orphan-1', kind: 'reward_payout',
    amount: 3, itemId: 'FI-ABC234', tagCode: 'FI-ABC234', uid: 'uid-finder',
    network: 'mainnet' });
  await updateQueueRecord(store, 'reward-FI-ABC234', { status: 'blocked', code: 'outgoing_wallet_not_funded' });
  const handler = makeManualPaymentsHandler({ app: 'FoundIt' },
    { piJson: { pi: fakePi(), json }, store, env: { ADMIN_SECRET: 'adm' } });

  let r = mockRes();
  await handler({ method: 'GET', headers: {} }, r);
  assert.equal(r.statusCode, 403);
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR));
  r = mockRes();
  await handler(adminReq('GET', undefined, 'wrong'), r);
  assert.equal(r.statusCode, 403);

  r = mockRes();
  await handler(adminReq('GET'), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.count, 2);
  const canonical = r.body.payments.find(p => p.idempotencyKey === 'reward-FI-ABC234');
  assert.equal(canonical.payoutAddress, ADDR);
  assert.equal(canonical.amount, 3);
  assert.equal(canonical.kind, 'reward_payout');
  assert.equal(canonical.itemId, 'FI-ABC234');
  assert.equal(canonical.duplicateItemWarning, true);
  assert.doesNotMatch(JSON.stringify(r.body), /uid-finder/);

  // Admin status still never carries the address (counts only).
  const status = makeAdminStatusHandler({ app: 'FoundIt' }, {
    piJson: { pi: async () => ({ incomplete_server_payments: [] }), json },
    env: { ADMIN_SECRET: 'adm', VERCEL_ENV: 'production' }, store, stellar: {},
  });
  r = mockRes();
  await status(adminReq('GET'), r);
  assert.deepEqual(r.body.store.queue.byStatus,
    { pending: 1, blocked: 1, sent: 0, manual_sent: 0 });
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR + '|uid-finder'));
});

test('manual mark: transitions, exact amount, txid shape, idempotent, conflicts, alert', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  await seedTagAndReport(store, { payoutAddress: ADDR });
  await enqueueQueueRecord(store, { id: 'reward-FI-ABC234', kind: 'reward_payout',
    amount: 3, itemId: 'FI-ABC234', tagCode: 'FI-ABC234', uid: 'uid-finder',
    payoutAddress: ADDR, network: 'mainnet' });
  await updateQueueRecord(store, 'reward-FI-ABC234',
    { status: 'blocked', code: 'outgoing_wallet_not_funded' });
  const alerts = alertCapture();
  const handler = makeManualPaymentsHandler({ app: 'FoundIt' },
    { piJson: { pi: fakePi(), json }, store, env: { ADMIN_SECRET: 'adm' },
      alertDeps: alerts.deps });

  let r = mockRes();
  await handler({ method: 'POST', headers: {},
    body: { idempotencyKey: 'reward-FI-ABC234', txid: TXID, amount: 3 } }, r);
  assert.equal(r.statusCode, 403);
  r = mockRes();
  await handler(adminReq('POST', { idempotencyKey: 'reward-FI-ABC234', txid: 'xyz', amount: 3 }), r);
  assert.equal(r.statusCode, 400);
  r = mockRes();
  await handler(adminReq('POST', { idempotencyKey: 'reward-FI-ABC234', txid: TXID, amount: 2.99 }), r);
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'manual_amount_mismatch');
  r = mockRes();
  await handler(adminReq('POST', { idempotencyKey: 'reward-NOPE1234', txid: TXID, amount: 3 }), r);
  assert.equal(r.statusCode, 404);
  assert.equal((await getQueueRecord(store, 'reward-FI-ABC234')).status, 'blocked');

  r = mockRes();
  await handler(adminReq('POST', { idempotencyKey: 'reward-FI-ABC234', txid: TXID.toUpperCase(), amount: 3 }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.manualSent, true);
  assert.equal(r.body.status, 'manual_sent');
  assert.equal(r.body.txid, TXID);
  assert.ok(r.body.manualSentAt);
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR + '|uid-finder'));
  const counts = await queueCounts(store);
  assert.deepEqual(counts.byStatus, { pending: 0, blocked: 0, sent: 0, manual_sent: 1 });
  // Tag/report reflect paid-manual for owner + finder.
  const tags = makeTagsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  r = mockRes();
  await tags(ownerReq('GET'), r);
  assert.equal(r.body.tags[0].status, 'rewarded');
  assert.equal(r.body.tags[0].rewardStatus, 'reward_paid_manual');
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR));
  // Audit alert: allowlisted only, no address/uid/txid.
  assert.equal(alerts.lines.length, 1);
  const payload = JSON.parse(alerts.lines[0].slice('PI_ADMIN_ALERT '.length));
  assert.equal(payload.event, 'manual_payout_sent');
  assert.equal(payload.amount, 3);
  assert.equal(payload.kind, 'reward_payout');
  assert.doesNotMatch(alerts.lines[0], new RegExp(ADDR + '|uid-finder|' + TXID));
  assert.equal(sanitizeAlert('manual_payout_sent',
    { payoutAddress: ADDR, uid: 'uid-finder', txid: TXID }).payoutAddress, undefined);

  // Idempotent same txid; conflict on a different txid; no second alert.
  r = mockRes();
  await handler(adminReq('POST', { idempotencyKey: 'reward-FI-ABC234', txid: TXID, amount: 3 }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.alreadySent, true);
  assert.equal(alerts.lines.length, 1);
  r = mockRes();
  await handler(adminReq('POST', { idempotencyKey: 'reward-FI-ABC234', txid: TXID2, amount: 3 }), r);
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'manual_already_sent_conflict');

  // Already automatic-sent: same txid idempotent, different refused.
  await enqueueQueueRecord(store, { id: 'refund-pay-2', kind: 'refund', amount: 1,
    itemId: 'FI-XYZ789', uid: 'uid-owner', network: 'mainnet' });
  await updateQueueRecord(store, 'refund-pay-2', { status: 'sent', txid: TXID2 });
  r = mockRes();
  await handler(adminReq('POST', { idempotencyKey: 'refund-pay-2', txid: TXID, amount: 1 }), r);
  assert.equal(r.statusCode, 409);
  r = mockRes();
  await handler(adminReq('POST', { idempotencyKey: 'refund-pay-2', txid: TXID2, amount: 1 }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.alreadySent, true);
  assert.equal(r.body.status, 'sent');
});

test('automatic paths never execute after manual_sent (handover, refund, admin payout)', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  await seedTagAndReport(store, { payoutAddress: ADDR });
  let executions = 0;
  const executePayout = async () => {
    executions++;
    throw Object.assign(new Error('Outgoing wallet not funded'),
      { code: 'outgoing_wallet_not_funded' });
  };
  const alerts = alertCapture();
  const confirm = makeConfirmHandoverHandler({
    piJson: { pi: fakePi(), json }, store, env: {}, executePayout, payoutDeps: {},
    alertDeps: alerts.deps,
  });
  let r = mockRes();
  await confirm(ownerReq('POST', { tagCode: 'FI-ABC234' }), r);
  assert.equal(r.statusCode, 202);
  assert.equal(executions, 1);
  // Queue captured the finder's voluntary address privately.
  assert.equal((await getQueueRecord(store, 'reward-FI-ABC234')).payoutAddress, ADDR);
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR + '|uid-finder'));

  const manual = makeManualPaymentsHandler({ app: 'FoundIt' },
    { piJson: { pi: fakePi(), json }, store, env: { ADMIN_SECRET: 'adm' },
      alertDeps: alerts.deps });
  r = mockRes();
  await manual(adminReq('POST', { idempotencyKey: 'reward-FI-ABC234', txid: TXID, amount: 3 }), r);
  assert.equal(r.body.manualSent, true);

  r = mockRes();
  await confirm(ownerReq('POST', { tagCode: 'FI-ABC234' }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.status, 'reward_paid_manual');
  assert.equal(r.body.paidManual, true);
  assert.equal(r.body.txid, TXID);
  assert.equal(executions, 1); // automatic payout never re-executed

  // Refund: address captured, blocked, marked manual, retry is terminal.
  let refundExecutions = 0;
  const refund = makeRefundHandler(
    { app: 'FoundIt', fundingKind: 'reward_escrow', metadataField: 'tagCode',
      itemField: 'tagCode', payoutKind: 'reward_payout', memoLabel: 'FoundIt refund' },
    { piJson: { pi: fakePi(), json }, store, env: {}, payoutDeps: {},
      alertDeps: alerts.deps,
      executePayout: async () => {
        refundExecutions++;
        throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' });
      } });
  // Tag has a finder report, so use a different item/payment pairing via
  // a fresh store record set: delete-refund guard only blocks its own tag.
  r = mockRes();
  await refund(ownerReq('POST', { itemId: 'FI-OTHER99', paymentId: 'pay-1',
    amount: 3.15, payoutAddress: ADDR2 }), r);
  assert.equal(r.statusCode, 400); // payment metadata tag mismatch guard
  const redis2 = fakeRedis(); const store2 = makeStore(redis2);
  const refund2 = makeRefundHandler(
    { app: 'FoundIt', fundingKind: 'reward_escrow', metadataField: 'tagCode',
      itemField: 'tagCode', payoutKind: 'reward_payout', memoLabel: 'FoundIt refund' },
    { piJson: { pi: fakePi(), json }, store: store2, env: {}, payoutDeps: {},
      alertDeps: alerts.deps,
      executePayout: async () => {
        refundExecutions++;
        throw Object.assign(new Error('not funded'), { code: 'outgoing_wallet_not_funded' });
      } });
  r = mockRes();
  await refund2(ownerReq('POST', { itemId: 'FI-ABC234', paymentId: 'pay-1',
    amount: 3.15, payoutAddress: 'S' + 'C'.repeat(55) }), r);
  assert.equal(r.statusCode, 400);
  assert.doesNotMatch([...redis2.kv.values()].join(' '), /SCCC/);
  r = mockRes();
  await refund2(ownerReq('POST', { itemId: 'FI-ABC234', paymentId: 'pay-1',
    amount: 3.15, payoutAddress: ADDR2 }), r);
  assert.equal(r.statusCode, 202);
  assert.equal(refundExecutions, 1);
  assert.equal((await getQueueRecord(store2, 'refund-pay-1')).payoutAddress, ADDR2);
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR2 + '|uid-owner'));

  const manual2 = makeManualPaymentsHandler({ app: 'FoundIt' },
    { piJson: { pi: fakePi(), json }, store: store2, env: { ADMIN_SECRET: 'adm' },
      alertDeps: alerts.deps });
  r = mockRes();
  await manual2(adminReq('POST', { idempotencyKey: 'refund-pay-1', txid: TXID, amount: 3.15 }), r);
  assert.equal(r.body.manualSent, true);

  const ownRefunds = makeOwnRefundsHandler({ piJson: { pi: fakePi(), json }, store: store2, env: {} });
  r = mockRes();
  await ownRefunds(ownerReq('GET'), r);
  assert.equal(r.body.refunds[0].refundStatus, 'refund_paid_manual');
  assert.equal(r.body.refunds[0].txid, TXID); // recipient's own txid
  assert.doesNotMatch(JSON.stringify(r.body), new RegExp(ADDR2 + '|uid-owner'));

  r = mockRes();
  await refund2(ownerReq('POST', { itemId: 'FI-ABC234', paymentId: 'pay-1', amount: 3.15 }), r);
  assert.equal(r.body.refundStatus, 'refund_paid_manual');
  assert.equal(r.body.paidManual, true);
  assert.equal(refundExecutions, 1); // never re-executed

  // Admin automatic payout endpoint also treats manual_sent as terminal.
  const payout = makePayoutHandler(
    { app: 'FoundIt', itemField: 'tagCode', kind: 'reward_payout', memoLabel: 'FoundIt reward' },
    { pi: fakePi(), stellar: {}, env: { ADMIN_SECRET: 'adm' }, store: store2,
      alertDeps: alerts.deps });
  r = mockRes();
  await payout(adminReq('POST', { tagCode: 'FI-ABC234', amount: 3.15,
    uid: 'uid-owner', idempotencyKey: 'refund-pay-1', kind: 'refund' }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.paidManual, true);
  assert.equal(r.body.payoutSent, true);
  assert.doesNotMatch(alerts.lines.join(' '), new RegExp(ADDR + '|' + ADDR2 + '|uid-finder|uid-owner'));
});

test('client + docs: voluntary field, paid-manual labels, manual WRP procedure', () => {
  const root = path.join(__dirname, '..');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(index, /name="payoutAddress"/);
  assert.match(index, /optional, voluntary/i);
  assert.match(index, /NEVER enter your seed phrase/);
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.match(app, /refund_paid_manual:'Refund paid manually/);
  assert.match(app, /\/api\/payout-address/);
  assert.match(app, /isValidPayoutAddress/);
  assert.doesNotMatch(app, /localStorage\.setItem\([^)]*payoutAddress/);
  for (const f of ['README.md', 'SUBMISSION.md']) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(s, /manual_sent/);
    assert.match(s, /\/api\/admin\/manual-payments/);
    assert.match(s, /receiving \(WRP\) wallet/);
    assert.match(s, /orphan/i);
    assert.match(s, /never.*seed/i);
  }
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.match(envExample, /manual-pay/);
});

test('function cap: payout-address shares refunds function via rewrite (12 max)', async () => {
  const root = path.join(__dirname, '..');
  const count = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith('.js') && !e.name.startsWith('_')) count.push(e.name);
    }
  })(path.join(root, 'api'));
  assert.ok(count.length <= 12, `serverless functions: ${count.length}`);
  const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert.ok(vercel.rewrites.some(r => r.source === '/api/payout-address' &&
    r.destination.includes('action=payout-address')));
  // Dispatch: payout-address action reaches the address handler (401
  // unauthenticated, not the refunds GET-only 405).
  const handler = require('../api/payments/refunds');
  let r = mockRes();
  await handler({ method: 'POST', headers: {}, query: { action: 'payout-address' },
    url: '/api/payments/refunds?action=payout-address', body: {} }, r);
  assert.equal(r.statusCode, 401);
  r = mockRes();
  await handler({ method: 'POST', headers: {}, query: {}, url: '/api/payments/refunds', body: {} }, r);
  assert.equal(r.statusCode, 405);
});
