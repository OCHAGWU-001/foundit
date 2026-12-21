'use strict';
// Store/queue/records tests: fake Upstash Redis REST + fake Pi only.
// No network, no real token/seed, no payment is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createStore, storeConfigured, publicQueueRecord, enqueueQueueRecord,
  updateQueueRecord, queueCounts, listQueueForRecipient,
} = require('../api/_store');
const {
  makeTagsHandler, makeFoundReportsHandler, makeConfirmHandoverHandler, makeOwnRefundsHandler,
} = require('../api/_records');
const { makeRefundHandler } = require('../api/_refund');
const { makePayoutHandler } = require('../api/_a2u');
const { makeAdminStatusHandler } = require('../api/_admin');
const L = require('../logic');

const json = (res, c, b) => { res.statusCode = c; res.body = b; };
function mockRes() {
  return { statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; },
    setHeader() { return this; },
    end(s) { this.body = JSON.parse(s); } };
}
// In-memory Upstash REST fake: single command array or /pipeline arrays.
function fakeRedis() {
  const kv = new Map(); const sets = new Map();
  const calls = [];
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
      case 'SMEMBERS': return [...(sets.get(args[0]) || [])];
      case 'SSCAN': return ['0', [...(sets.get(args[0]) || [])]];
      case 'SCARD': return (sets.get(args[0]) || new Set()).size;
      case 'DEL': { const had = kv.delete(args[0]); return had ? 1 : 0; }
      case 'EVAL': {
        // Token-checked lock release: EVAL script 1 key token
        const key = args[2]; const token = args[3];
        if (kv.get(key) === token) { kv.delete(key); return 1; }
        return 0;
      }
      default: throw new Error('unknown command ' + name);
    }
  }
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    const body = JSON.parse(opts.body);
    const data = String(url).endsWith('/pipeline')
      ? body.map(cmd => ({ result: run(cmd) }))
      : { result: run(body) };
    return { ok: true, status: 200, json: async () => data };
  };
  return { kv, sets, calls, fetchImpl };
}
function makeStore(redis, extraEnv) {
  return createStore({
    env: Object.assign({
      UPSTASH_REDIS_REST_URL: 'https://fake.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
      VERCEL_ENV: 'production',
    }, extraEnv || {}),
    fetch: redis.fetchImpl,
  });
}
const fundingPayment = {
  identifier: 'pay-1', user_uid: 'uid-owner', amount: 3.15, direction: 'user_to_app',
  network: 'Pi Mainnet', metadata: { kind: 'reward_escrow', tagCode: 'FI-ABC234' },
  status: { developer_approved: true, transaction_verified: true, developer_completed: true, cancelled: false },
  transaction: { txid: 'tx-1' },
};
function fakePi(payment) {
  return async (p, opts = {}) => {
    if (p === '/me') {
      if (opts.token === 'token-owner') return { uid: 'uid-owner', username: 'ownername' };
      if (opts.token === 'token-finder') return { uid: 'uid-finder', username: 'findername' };
      throw Object.assign(new Error('bad token'), { status: 401 });
    }
    if (p.startsWith('/payments/')) return payment || fundingPayment;
    throw new Error('unexpected ' + p);
  };
}
const ownerReq = (method, body, extra) => Object.assign(
  { method, headers: { authorization: 'Bearer token-owner' }, body }, extra || {});
const finderReq = (method, body) => ({ method, headers: { authorization: 'Bearer token-finder' }, body });

test('store: logs-only fallback when env unset/invalid, timeout is sanitized', async () => {
  assert.equal(storeConfigured({}), false);
  assert.equal(storeConfigured({ UPSTASH_REDIS_REST_URL: 'http://example.com', UPSTASH_REDIS_REST_TOKEN: 't' }), false);
  const off = createStore({ env: {} });
  assert.equal(off.configured, false);
  assert.deepEqual(off.status(), { configured: false, provider: null, mode: 'logs-only', network: 'mainnet' });
  assert.equal(await off.getJSON('k'), null);
  assert.equal(await off.setJSON('k', {}), false);
  assert.deepEqual(await enqueueQueueRecord(off, { id: 'x', uid: 'uid-1', amount: 1 }),
    { stored: false, created: false, record: null, code: 'store_not_configured' });
  const hung = createStore({
    env: { UPSTASH_REDIS_REST_URL: 'https://fake.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'sekret-token' },
    fetch: () => new Promise(() => {}), timeoutMs: 20,
  });
  await assert.rejects(() => hung.getJSON('k'),
    e => e.code === 'store_timeout' && !/sekret-token|fake\.upstash/.test(e.message));
});

test('queue: idempotent enqueue, conflict refusal, attempts/status/counts, uid stripped', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  const input = { id: 'refund-pay-1', kind: 'refund', amount: 3.15, itemId: 'FI-ABC234',
    tagCode: 'FI-ABC234', paymentId: 'pay-1', network: 'mainnet', uid: 'uid-owner' };
  const first = await enqueueQueueRecord(store, input);
  assert.equal(first.created, true);
  assert.equal(first.record.status, 'pending');
  assert.equal(first.record.attempts, 0);
  const again = await enqueueQueueRecord(store, input);
  assert.equal(again.created, false);
  assert.equal(again.record.createdAt, first.record.createdAt);
  await assert.rejects(() => enqueueQueueRecord(store, { ...input, amount: 99 }),
    e => e.code === 'queue_idempotency_conflict');
  await updateQueueRecord(store, 'refund-pay-1', { status: 'pending', code: null }, { incrementAttempt: true });
  const blocked = await updateQueueRecord(store, 'refund-pay-1',
    { status: 'blocked', code: 'outgoing_wallet_not_funded' });
  assert.equal(blocked.record.attempts, 1);
  assert.ok(blocked.record.lastAttemptAt);
  let counts = await queueCounts(store);
  assert.deepEqual(counts, { total: 1, byStatus: { pending: 0, blocked: 1, sent: 0, manual_sent: 0 }, code: null });
  const sent = await updateQueueRecord(store, 'refund-pay-1',
    { status: 'sent', code: 'refund_sent_automatic', payoutPaymentId: 'pay-2', txid: 'tx-2' });
  assert.ok(sent.record.sentAt);
  counts = await queueCounts(store);
  assert.deepEqual(counts.byStatus, { pending: 0, blocked: 0, sent: 1, manual_sent: 0 });
  const pub = publicQueueRecord(sent.record);
  assert.equal(pub.payoutPaymentId, 'pay-2');
  assert.equal(pub.refundPaymentId, 'pay-2');
  assert.doesNotMatch(JSON.stringify(pub), /uid-owner/);
  const mine = await listQueueForRecipient(store, 'uid-owner', 'refund');
  assert.equal(mine.length, 1);
  assert.equal((await listQueueForRecipient(store, 'uid-finder', 'refund')).length, 0);
  // Raw uid never appears in a Redis key (indexes are hashed).
  for (const key of [...redis.kv.keys(), ...redis.sets.keys()]) assert.doesNotMatch(key, /uid-owner/);
});

async function seedTag(store, depsExtra) {
  const handler = makeTagsHandler(Object.assign(
    { piJson: { pi: fakePi(), json }, store, env: {} }, depsExtra || {}));
  const res = mockRes();
  await handler(ownerReq('POST', { id: 't-1', code: 'FI-ABC234', itemType: 'Bag / luggage',
    label: 'Blue travel backpack', reward: 3, paymentId: 'pay-1' }), res);
  return res;
}

test('tags: funded record verifies payment, own/public views leak no personal data', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  const res = await seedTag(store);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.stored, true);
  assert.equal(res.body.tag.funded, true);
  assert.equal(res.body.tag.funding.verified, true);
  assert.doesNotMatch(JSON.stringify(res.body), /uid-owner|ownername/);

  const handler = makeTagsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  let r = mockRes();
  await handler(ownerReq('GET'), r);
  assert.equal(r.body.tags.length, 1);
  assert.equal(r.body.tags[0].label, 'Blue travel backpack');
  assert.doesNotMatch(JSON.stringify(r.body), /uid-owner|ownername/);

  r = mockRes();
  await handler({ method: 'GET', headers: {}, url: '/api/tags?code=FI-ABC234' }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.tag.reward, 3);
  assert.doesNotMatch(JSON.stringify(r.body), /Blue travel|uid-owner|ownername|pay-1/);

  // Another Pioneer cannot take over the code; wrong-owner payment rejected.
  r = mockRes();
  await handler(finderReq('POST', { code: 'FI-ABC234', itemType: 'Keys', label: 'My keys', reward: 1 }), r);
  assert.equal(r.statusCode, 409);
  r = mockRes();
  await handler(finderReq('POST', { code: 'FI-XYZ789', itemType: 'Keys', label: 'My keys', reward: 3, paymentId: 'pay-1' }), r);
  assert.equal(r.statusCode, 403);

  // Logs-only fallback: verified but honestly not stored.
  const offHandler = makeTagsHandler({ piJson: { pi: fakePi(), json }, store: createStore({ env: {} }), env: {} });
  r = mockRes();
  await offHandler(ownerReq('POST', { code: 'FI-ABC234', itemType: 'Bag / luggage', label: 'Blue bag', reward: 3, paymentId: 'pay-1' }), r);
  assert.equal(r.statusCode, 202);
  assert.equal(r.body.stored, false);
  r = mockRes();
  await offHandler(ownerReq('GET'), r);
  assert.deepEqual(r.body.tags, []);
});

test('found report: finderUid captured server-only, coarse city + ransom screened', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  await seedTag(store);
  const handler = makeFoundReportsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  let r = mockRes();
  await handler({ method: 'POST', headers: {}, body: {} }, r);
  assert.equal(r.statusCode, 401);

  r = mockRes();
  await handler(finderReq('POST', { code: 'FI-ABC234', city: '12 Allen Avenue, Lagos',
    message: 'Found your bag at the taxi rank, it is safe.' }), r);
  assert.equal(r.statusCode, 400);
  assert.match(r.body.error, /City only/);

  r = mockRes();
  await handler(finderReq('POST', { code: 'FI-ABC234', city: 'Lagos',
    message: 'Pay me more or else you never see it again.' }), r);
  assert.equal(r.statusCode, 400);

  r = mockRes();
  await handler(ownerReq('POST', { code: 'FI-ABC234', city: 'Lagos',
    message: 'Found my own bag at the taxi rank today.' }), r);
  assert.equal(r.statusCode, 400);

  const body = { code: 'FI-ABC234', city: 'Lagos',
    message: 'Found your bag at the airport taxi rank. Safe at the staff desk.',
    handover: 'Public place / staff desk' };
  r = mockRes();
  await handler(finderReq('POST', body), r);
  assert.equal(r.statusCode, 201);
  assert.equal(r.body.finderCaptured, true);
  assert.doesNotMatch(JSON.stringify(r.body), /uid-finder|findername|uid-owner/);
  // Server record holds the uid for payout; keys do not.
  const raw = [...redis.kv.values()].join(' ');
  assert.match(raw, /uid-finder/);
  for (const key of [...redis.kv.keys(), ...redis.sets.keys()]) assert.doesNotMatch(key, /uid-finder/);

  r = mockRes();
  await handler(finderReq('POST', body), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.duplicate, true);

  r = mockRes();
  await handler(ownerReq('GET'), r);
  assert.equal(r.body.reports.length, 1);
  assert.equal(r.body.reports[0].city, 'Lagos');
  assert.equal(r.body.reports[0].role, 'owner');
  assert.doesNotMatch(JSON.stringify(r.body), /uid-finder|findername/);
});

test('confirm handover: owner-only, queued pending_blocked then sent, never double-pays', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  await seedTag(store);
  const reports = makeFoundReportsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  let r = mockRes();
  await reports(finderReq('POST', { code: 'FI-ABC234', city: 'Lagos',
    message: 'Found your bag at the airport taxi rank. Safe at the staff desk.' }), r);
  assert.equal(r.statusCode, 201);

  let attempts = 0; const seen = [];
  const executePayout = async (args) => {
    attempts++; seen.push(args);
    if (attempts === 1) throw Object.assign(new Error('Outgoing wallet not funded'),
      { code: 'outgoing_wallet_not_funded' });
    return { paymentId: 'reward-pay-1', txid: 'reward-tx-1', network: 'mainnet' };
  };
  const alerts = [];
  const confirm = makeConfirmHandoverHandler({
    piJson: { pi: fakePi(), json }, store, env: {}, executePayout, payoutDeps: {},
    alertDeps: { env: {}, logger: { log: s => alerts.push(s) } },
  });
  r = mockRes();
  await confirm(finderReq('POST', { tagCode: 'FI-ABC234' }), r);
  assert.equal(r.statusCode, 403);
  assert.equal(attempts, 0);

  r = mockRes();
  await confirm(ownerReq('POST', { tagCode: 'FI-ABC234' }), r);
  assert.equal(r.statusCode, 202);
  assert.equal(r.body.status, 'pending_blocked');
  assert.equal(r.body.code, 'outgoing_wallet_not_funded');
  assert.equal(r.body.payoutSent, false);
  assert.equal(r.body.queue.status, 'blocked');
  assert.equal(r.body.queue.attempts, 1);
  assert.doesNotMatch(JSON.stringify(r.body), /uid-finder/);
  assert.equal(seen[0].input.uid, 'uid-finder');
  assert.equal(seen[0].input.amount, 3);

  r = mockRes();
  await confirm(ownerReq('POST', { tagCode: 'FI-ABC234' }), r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.payoutSent, true);
  assert.equal(r.body.queue.status, 'sent');
  assert.equal(r.body.queue.attempts, 2);
  assert.equal(seen[1].input.idempotencyKey, seen[0].input.idempotencyKey);

  r = mockRes();
  await confirm(ownerReq('POST', { tagCode: 'FI-ABC234' }), r);
  assert.equal(r.body.alreadySent, true);
  assert.equal(attempts, 2); // no third payout attempt
  assert.doesNotMatch(alerts.join(' '), /uid-finder|uid-owner/);

  const tags = makeTagsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  r = mockRes();
  await tags(ownerReq('GET'), r);
  assert.equal(r.body.tags[0].status, 'rewarded');
});

test('refund queue + own refunds GET; admin payout queued; admin status counts', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  let refundAttempts = 0;
  const refund = makeRefundHandler(
    { app: 'FoundIt', fundingKind: 'reward_escrow', metadataField: 'tagCode',
      itemField: 'tagCode', payoutKind: 'reward_payout', memoLabel: 'FoundIt refund' },
    { piJson: { pi: fakePi(), json }, store, env: {}, payoutDeps: {},
      alertDeps: { env: {}, logger: { log() {} } },
      executePayout: async () => {
        refundAttempts++;
        if (refundAttempts === 1) throw Object.assign(new Error('not funded'),
          { code: 'outgoing_wallet_not_funded' });
        return { paymentId: 'refund-pay-1', txid: 'refund-tx-1', network: 'mainnet' };
      } });
  let r = mockRes();
  await refund(ownerReq('POST', { itemId: 'FI-ABC234', paymentId: 'pay-1', amount: 3.15 }), r);
  assert.equal(r.statusCode, 202);
  assert.equal(r.body.stored, true);
  assert.equal(r.body.queue.status, 'blocked');
  assert.equal(r.body.queue.attempts, 1);
  assert.equal(r.body.network, 'mainnet');
  assert.doesNotMatch(JSON.stringify(r.body), /uid-owner/);

  const ownRefunds = makeOwnRefundsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  r = mockRes();
  await ownRefunds(ownerReq('GET'), r);
  assert.equal(r.body.refunds.length, 1);
  assert.equal(r.body.refunds[0].refundStatus, 'requested_pending_operator_payout');
  assert.equal(r.body.refunds[0].title, 'FI-ABC234');
  assert.doesNotMatch(JSON.stringify(r.body), /uid-owner/);
  r = mockRes();
  await ownRefunds(finderReq('GET'), r);
  assert.equal(r.body.refunds.length, 0);

  r = mockRes();
  await refund(ownerReq('POST', { itemId: 'FI-ABC234', paymentId: 'pay-1', amount: 3.15 }), r);
  assert.equal(r.body.refundSent, true);
  assert.equal(r.body.queue.attempts, 2);
  r = mockRes();
  await refund(ownerReq('POST', { itemId: 'FI-ABC234', paymentId: 'pay-1', amount: 3.15 }), r);
  assert.equal(r.body.alreadySent, true);
  assert.equal(refundAttempts, 2);

  // Admin payout endpoint queues too (blocked: no outgoing seed in env).
  const payout = makePayoutHandler(
    { app: 'FoundIt', itemField: 'tagCode', kind: 'reward_payout', memoLabel: 'FoundIt reward' },
    { pi: fakePi(), stellar: {}, env: { ADMIN_SECRET: 'adm' }, store,
      alertDeps: { env: {}, logger: { log() {} } } });
  r = mockRes();
  await payout({ method: 'POST', headers: { 'x-admin-secret': 'adm' },
    body: { tagCode: 'FI-XYZ789', amount: 1, uid: 'uid-finder', idempotencyKey: 'reward-manual-1' } }, r);
  assert.equal(r.statusCode, 503);
  assert.equal(r.body.stored, true);
  assert.equal(r.body.queue.status, 'blocked');
  assert.doesNotMatch(JSON.stringify(r.body), /uid-finder/);

  const status = makeAdminStatusHandler({ app: 'FoundIt' }, {
    piJson: { pi: async () => ({ incomplete_server_payments: [] }), json },
    env: { ADMIN_SECRET: 'adm', VERCEL_ENV: 'production' }, store, stellar: {},
  });
  r = mockRes();
  await status({ method: 'GET', headers: { 'x-admin-secret': 'adm' } }, r);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.config.storeConfigured, true);
  assert.equal(r.body.store.configured, true);
  assert.equal(r.body.store.mode, 'redis');
  assert.deepEqual(r.body.store.queue.byStatus, { pending: 0, blocked: 1, sent: 1, manual_sent: 0 });
  assert.doesNotMatch(JSON.stringify(r.body), /uid-owner|uid-finder|test-token/);

  const offStatus = makeAdminStatusHandler({ app: 'FoundIt' }, {
    piJson: { pi: async () => ({ incomplete_server_payments: [] }), json },
    env: { ADMIN_SECRET: 'adm', VERCEL_ENV: 'preview' }, stellar: {},
  });
  r = mockRes();
  await offStatus({ method: 'GET', headers: { 'x-admin-secret': 'adm' } }, r);
  assert.equal(r.body.store.configured, false);
  assert.equal(r.body.store.mode, 'logs-only');
  assert.equal(r.body.store.queue.total, null);
  assert.equal(r.body.store.queue.code, 'store_not_configured');
});

test('client merge: server tags/reports/refunds over local demo fallback', () => {
  const local = [
    { id: 'demo-1', demo: true, code: 'FI-DEMO42', label: 'Demo', reward: 3, status: 'active' },
    { id: 't-1', code: 'FI-ABC234', label: 'Blue bag', reward: 3, status: 'active', owner: 'ownername' },
  ];
  const merged = L.mergeTags(local, [
    { id: 't-1', code: 'FI-ABC234', label: 'Blue bag', reward: 3, status: 'found', server: true,
      foundReport: { reportId: 'report-1', city: 'Lagos', message: 'Safe at desk', handover: 'Public place / staff desk' } },
    { id: 't-2', code: 'FI-XYZ789', label: 'Keys', reward: 1, status: 'active', server: true },
  ]);
  assert.equal(merged.length, 3); // demo fallback kept
  assert.equal(merged.find(t => t.code === 'FI-ABC234').status, 'found');
  assert.equal(merged.find(t => t.code === 'FI-ABC234').owner, 'ownername');
  const withReports = L.mergeFoundReports(merged, [
    { id: 'report-2', tagCode: 'FI-XYZ789', city: 'Abuja', message: 'Keys at gate desk', handover: 'Public place / staff desk', role: 'owner', createdAt: '2026-12-21T10:00:00Z' },
    { id: 'report-3', tagCode: 'FI-DEMO42', city: 'Lagos', message: 'mine', role: 'finder', createdAt: '2026-12-21T11:00:00Z' },
  ]);
  assert.equal(withReports.find(t => t.code === 'FI-XYZ789').status, 'found');
  assert.equal(withReports.find(t => t.code === 'FI-DEMO42').foundReport, undefined);
  const refunds = L.mergeRefunds(
    [{ id: 'refund-1', itemId: 't-1', title: 'FI-ABC234', amount: 3.15, paymentId: 'pay-1', status: 'requested_pending_operator_payout' }],
    [{ id: 'refund-pay-1', itemId: 'FI-ABC234', title: 'FI-ABC234', amount: 3.15, paymentId: 'pay-1',
       status: 'sent', refundStatus: 'refund_sent_automatic', txid: 'tx-9', attempts: 2 }]);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].status, 'refund_sent_automatic');
  assert.equal(refunds[0].attempts, 2);

  const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.match(app, /\/api\/tags/);
  assert.match(app, /\/api\/found-reports/);
  assert.match(app, /\/api\/handover\/confirm/);
  assert.match(app, /\/api\/payments\/refunds/);
  assert.match(app, /mergeTags/);
  assert.doesNotMatch(app, /finderUid/);
  assert.doesNotMatch(app, /\/api\/payments\/payout/);
});

test('docs + env example: exact separate Upstash Production/Preview setup', () => {
  const root = path.join(__dirname, '..');
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.match(envExample, /UPSTASH_REDIS_REST_URL=/);
  assert.match(envExample, /UPSTASH_REDIS_REST_TOKEN=/);
  assert.match(envExample, /KV_REST_API_URL/);
  assert.match(envExample, /KV_REST_API_TOKEN/);
  for (const f of ['README.md', 'SUBMISSION.md']) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(s, /UPSTASH_REDIS_REST_URL/);
    assert.match(s, /UPSTASH_REDIS_REST_TOKEN/);
    assert.match(s, /KV_REST_API_URL/);
    assert.match(s, /KV_REST_API_TOKEN/);
    assert.match(s, /separate/i);
    assert.match(s, /Production/);
    assert.match(s, /Preview/);
    assert.match(s, /logs-only/i);
  }
});

test('store accepts KV_REST_API_* aliases (Vercel Marketplace), UPSTASH_* wins, mixed pair works', async () => {
  const kvEnv = { KV_REST_API_URL: 'https://fake-kv.upstash.io', KV_REST_API_TOKEN: 'test-token', VERCEL_ENV: 'production' };
  assert.equal(storeConfigured(kvEnv), true);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'https://fake-kv.upstash.io' }), false);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'http://fake-kv.upstash.io', KV_REST_API_TOKEN: 't' }), false);
  assert.equal(storeConfigured({ UPSTASH_REDIS_REST_URL: 'https://x.invalid', KV_REST_API_TOKEN: 't' }), true);
  assert.equal(storeConfigured({ KV_REST_API_URL: 'https://x.invalid', UPSTASH_REDIS_REST_TOKEN: 't' }), true);
  const redis = fakeRedis();
  const store = createStore({ env: kvEnv, fetch: redis.fetchImpl });
  assert.equal(store.configured, true);
  assert.equal(store.status().mode, 'redis');
  assert.equal(await store.setJSON('tag:FI-KV', { id: 'FI-KV' }), true);
  assert.deepEqual(await store.getJSON('tag:FI-KV'), { id: 'FI-KV' });
  assert.ok(redis.calls.length > 0);
  assert.ok(redis.calls.every(c => String(c.url).startsWith('https://fake-kv.upstash.io')));
  assert.ok(redis.calls.every(c => c.opts.headers.Authorization === 'Bearer test-token'));
  const redis2 = fakeRedis();
  const both = createStore({ env: { UPSTASH_REDIS_REST_URL: 'https://fake.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'test-token', ...kvEnv }, fetch: redis2.fetchImpl });
  await both.setJSON('tag:FI-BOTH', { id: 'FI-BOTH' });
  assert.ok(redis2.calls.every(c => String(c.url).startsWith('https://fake.upstash.io')));
});
