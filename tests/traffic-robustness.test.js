'use strict';
// Traffic-robustness audit tests (21 Dec 2026): rate limits, body cap,
// bounded listings, reduced index writes, cross-instance payout lock,
// one-report-per-finder, creation caps, fail-closed A2U resume check.
// Fake Redis/Pi only — no network, no payment is ever made.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createStore, hashUid, enqueueQueueRecord, queueCounts, withStoreLock,
  MAX_LIST_RECORDS,
} = require('../api/_store');
const { makeTagsHandler, makeFoundReportsHandler } = require('../api/_records');
const { makePayoutHandler } = require('../api/_a2u');
const piLib = require('../api/_pi');

const json = (res, c, b, headers) => { res.statusCode = c; res.body = b; res.headers = headers || null; };
function mockRes() {
  return { statusCode: null, body: null, headers: null,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { (this.headers = this.headers || {})[k] = v; return this; },
    end(s) { this.body = JSON.parse(s); } };
}
function fakeRedis() {
  const kv = new Map(); const sets = new Map(); const calls = [];
  function run(cmd) {
    const [name, ...args] = cmd.map(String);
    calls.push(name.toUpperCase());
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
      case 'DEL': return kv.delete(args[0]) ? 1 : 0;
      case 'EVAL': {
        if (kv.get(args[2]) === args[3]) { kv.delete(args[2]); return 1; }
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
  return { kv, sets, calls, fetchImpl };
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
let ipSeq = 0;
const freshIp = () => `203.0.113.${++ipSeq}`;
const ownerReq = (method, body) => ({ method,
  headers: { authorization: 'Bearer token-owner', 'x-real-ip': freshIp() }, body });
const finderReq = (method, body) => ({ method,
  headers: { authorization: 'Bearer token-finder', 'x-real-ip': freshIp() }, body });

async function seedTag(store) {
  const handler = makeTagsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  const res = mockRes();
  await handler(ownerReq('POST', { id: 't-1', code: 'FI-ABC234', itemType: 'Bag / luggage',
    label: 'Blue travel backpack', reward: 3, paymentId: 'pay-1' }), res);
  assert.equal(res.statusCode, 201);
  return handler;
}

test('rate limiter: fixed window per key, public tag enumeration gets 429', async () => {
  const key = 'unit:' + freshIp();
  assert.equal(piLib.rateLimitedKey(key, 2, 60000), false);
  assert.equal(piLib.rateLimitedKey(key, 2, 60000), false);
  assert.equal(piLib.rateLimitedKey(key, 2, 60000), true);

  const store = createStore({ env: {} }); // logs-only: limit fires before store
  const handler = makeTagsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  const ip = freshIp();
  let res;
  for (let i = 0; i < 121; i++) {
    res = mockRes();
    await handler({ method: 'GET', headers: { 'x-real-ip': ip }, url: '/api/tags?code=FI-ABC234' }, res);
  }
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'rate_limited');
});

test('body cap + cache headers: oversized body 413, API no-store, public tag short CDN cache', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  const handler = await seedTag(store);
  let res = mockRes();
  await handler(ownerReq('POST', { code: 'FI-XYZ789', itemType: 'Keys',
    label: 'x'.repeat(20000), reward: 1 }), res);
  assert.equal(res.statusCode, 413);

  res = mockRes();
  await handler({ method: 'GET', headers: { 'x-real-ip': freshIp() }, url: '/api/tags?code=FI-ABC234' }, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['Cache-Control'], /s-maxage=30/);

  const direct = mockRes();
  piLib.json(direct, 200, { ok: true });
  assert.equal(direct.headers['Cache-Control'], 'no-store');
});

test('pi client: upstream error text never leaks to clients', async () => {
  const prevFetch = global.fetch; const prevKey = process.env.PI_API_KEY;
  process.env.PI_API_KEY = 'test-key';
  global.fetch = async () => ({ ok: false, status: 500,
    json: async () => ({ error: 'internal db host secret.example exploded' }) });
  try {
    await assert.rejects(() => piLib.pi('/payments/x', { method: 'GET' }),
      e => e.status === 500 && !/secret\.example|exploded/.test(e.message));
    global.fetch = async () => { throw new Error('getaddrinfo secret.example'); };
    await assert.rejects(() => piLib.pi('/payments/x', { method: 'GET' }),
      e => e.code === 'pi_unavailable' && !/secret\.example/.test(e.message));
  } finally {
    global.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.PI_API_KEY; else process.env.PI_API_KEY = prevKey;
  }
});

test('bounded listing: SSCAN+MGET capped, no SMEMBERS', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  const idx = store.key('index', 'owner-tags', hashUid('uid-x'));
  const members = [];
  for (let i = 0; i < MAX_LIST_RECORDS + 100; i++) {
    const k = store.key('tag', 'FI-T' + i);
    redis.kv.set(k, JSON.stringify({ id: 't-' + i }));
    members.push(k);
  }
  redis.sets.set(idx, new Set(members));
  const records = await store.listRecords(idx);
  assert.equal(records.length, MAX_LIST_RECORDS);
  assert.ok(!redis.calls.includes('SMEMBERS'));
  assert.deepEqual(redis.calls, ['SSCAN', 'MGET']); // 2 commands total
});

test('queue writes: only read indexes, repeat enqueue is 2 commands, counts pipelined', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  const input = { id: 'refund-pay-1', kind: 'refund', amount: 3.15,
    itemId: 'FI-ABC234', tagCode: 'FI-ABC234', paymentId: 'pay-1',
    network: 'mainnet', uid: 'uid-owner' };
  await enqueueQueueRecord(store, input);
  for (const key of redis.sets.keys()) {
    assert.doesNotMatch(key, /index:queue$|queue-item/);
  }
  redis.calls.length = 0;
  const again = await enqueueQueueRecord(store, input);
  assert.equal(again.created, false);
  assert.deepEqual(redis.calls, ['SET', 'GET']); // no index backfill pipeline
  const counts = await queueCounts(store);
  assert.deepEqual(counts, { total: 1, byStatus: { pending: 1, blocked: 0, sent: 0, manual_sent: 0 }, code: null });
});

test('payout lock: waiter proceeds after release, timeout is retryable 409, release is token-checked', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  const order = [];
  const first = withStoreLock(store, 'payout', async () => {
    await new Promise(r => setTimeout(r, 60));
    order.push('first');
  }, { pollMs: 10 });
  const second = withStoreLock(store, 'payout', async () => { order.push('second'); },
    { pollMs: 10, waitMs: 2000 });
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first', 'second']);

  // Held lock + short wait -> payout_in_progress, fn never runs.
  await store.command('SET', store.key('lock', 'payout'), 'other-token', 'NX', 'PX', 60000);
  let ran = false;
  await assert.rejects(
    () => withStoreLock(store, 'payout', async () => { ran = true; },
      { pollMs: 5, waitMs: 20 }),
    e => e.code === 'payout_in_progress' && e.status === 409);
  assert.equal(ran, false);
  // Someone else's lock survives our failed attempt.
  assert.equal(redis.kv.get(store.key('lock', 'payout')), 'other-token');

  // Logs-only store: no lock available, fn still runs (documented residual).
  assert.equal(await withStoreLock(createStore({ env: {} }), 'payout', async () => 42), 42);
});

test('found reports: one per finder per tag even if reworded; per-tag cap', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  await seedTag(store);
  const handler = makeFoundReportsHandler({ piJson: { pi: fakePi(), json }, store, env: {} });
  let res = mockRes();
  await handler(finderReq('POST', { code: 'FI-ABC234', city: 'Lagos',
    message: 'Found your bag at the airport taxi rank. Safe at the staff desk.' }), res);
  assert.equal(res.statusCode, 201);
  res = mockRes();
  await handler(finderReq('POST', { code: 'FI-ABC234', city: 'Abuja',
    message: 'Different wording, same finder, trying to report again here.' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.duplicate, true);
  res = mockRes();
  await handler(ownerReq('GET'), res);
  assert.equal(res.body.reports.length, 1);

  // Per-tag cap: prefill tag-reports index to the cap, new finder refused.
  const redis2 = fakeRedis(); const store2 = makeStore(redis2);
  await seedTag(store2);
  redis2.sets.set(store2.key('index', 'tag-reports', 'FI-ABC234'),
    new Set(Array.from({ length: 20 }, (_, i) => 'report-dummy-' + i)));
  const handler2 = makeFoundReportsHandler({ piJson: { pi: fakePi(), json }, store: store2, env: {} });
  res = mockRes();
  await handler2(finderReq('POST', { code: 'FI-ABC234', city: 'Lagos',
    message: 'Found your bag at the airport taxi rank. Safe at the staff desk.' }), res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'report_limit');
});

test('tag creation: per-owner cap checked before funding, NX claim loses cleanly', async () => {
  const redis = fakeRedis(); const store = makeStore(redis);
  redis.sets.set(store.key('index', 'owner-tags', hashUid('uid-owner')),
    new Set(Array.from({ length: 100 }, (_, i) => 'tag-dummy-' + i)));
  let piCalls = 0;
  const countingPi = async (p, opts) => { piCalls++; return fakePi()(p, opts); };
  const handler = makeTagsHandler({ piJson: { pi: countingPi, json }, store, env: {} });
  const res = mockRes();
  await handler(ownerReq('POST', { code: 'FI-XYZ789', itemType: 'Keys',
    label: 'My house keys', reward: 1, paymentId: 'pay-1' }), res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.code, 'tag_limit');
  assert.equal(piCalls, 1); // /me only; funding payment never verified/charged path

  const redis2 = fakeRedis(); const store2 = makeStore(redis2);
  assert.equal(await store2.createRecordNX('k1', { a: 1 }, ['idx1']), true);
  assert.equal(await store2.createRecordNX('k1', { a: 2 }, ['idx1']), false);
  assert.deepEqual(JSON.parse(redis2.kv.get('k1')), { a: 1 });
});

test('a2u: incomplete-payments check failure fails closed, creates nothing', async () => {
  const FROM = 'GOUTGOINGWALLETAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const stellar = {
    Keypair: { fromSecret: () => ({ publicKey: () => FROM }) },
    Horizon: { Server: class {
      async loadAccount() { return { balances: [{ asset_type: 'native', balance: '10' }] }; }
      async fetchBaseFee() { return 100000; }
      async submitTransaction() { throw new Error('must not submit'); }
    } },
    TransactionBuilder: class { addOperation() { return this; } addMemo() { return this; } build() { return { sign() {} }; } },
    Operation: { payment: o => o }, Asset: { native: () => 'native' }, Memo: { text: t => t },
  };
  const piCalls = [];
  const pi = async (path) => {
    piCalls.push(path);
    if (path === '/payments/incomplete_server_payments') {
      throw Object.assign(new Error('Pi Platform API unavailable'), { status: 502 });
    }
    throw new Error('must not create: ' + path);
  };
  const handler = makePayoutHandler(
    { app: 'FoundIt', itemField: 'tagCode', kind: 'reward_payout', memoLabel: 'FoundIt reward' },
    { pi, stellar, env: { ADMIN_SECRET: 'adm', PI_WALLET_SEED: 'SFAKE', PI_NETWORK: 'testnet' },
      alertDeps: { env: {}, logger: { log() {} } } });
  const res = mockRes();
  await handler({ method: 'POST',
    headers: { 'x-admin-secret': 'adm', 'x-real-ip': freshIp() },
    body: { tagCode: 'FI-ABC234', amount: 1, uid: 'uid-finder', idempotencyKey: 'reward-FI-ABC234' } }, res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'incomplete_check_failed');
  assert.equal(res.body.payoutSent, false);
  assert.deepEqual(piCalls, ['/payments/incomplete_server_payments']);
});
