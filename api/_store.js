'use strict';
// Optional durable server store (21 Dec 2026): Upstash Redis over its REST
// API, configured by UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
// (or the Vercel Marketplace aliases KV_REST_API_URL + KV_REST_API_TOKEN)
// in the hosting env (Production = Mainnet database, Preview = a separate
// Testnet database; see README). No SDK dependency: one HTTPS POST per
// command/pipeline with a hard timeout.
//
// Graceful logs-only fallback: when the env pair is unset/invalid the store
// reports configured:false and every read/write is a no-op, so refunds,
// payouts and the local demo keep working exactly as before (admin alerts
// still go to Vercel Logs) — nothing is claimed stored. When configured but
// unreachable, calls throw a sanitized store_unavailable/store_timeout
// error (never containing the URL or token) and callers decide whether to
// fall back or surface it.
//
// Records are JSON strings; indexes are Redis sets. A recipient/owner/
// finder uid may exist inside a server record (it is required to pay or to
// authorize), but index keys use a SHA-256 hash of the uid, and uid must
// never be copied into logs, alerts, client responses or admin status —
// use publicQueueRecord()/the record sanitizers for anything outbound.
const crypto = require('crypto');

const STORE_TIMEOUT_MS = 3000;
const QUEUE_STATUSES = ['pending', 'blocked', 'sent'];

function networkOf(env) {
  const raw = String((env && env.PI_NETWORK) ||
    (env && env.VERCEL_ENV === 'preview' ? 'testnet' : 'mainnet')).toLowerCase();
  return raw === 'testnet' ? 'testnet' : 'mainnet';
}
// Env names: UPSTASH_REDIS_REST_URL/TOKEN, or the Vercel Marketplace
// aliases KV_REST_API_URL/KV_REST_API_TOKEN (injected by the Upstash
// integration). UPSTASH_* wins when both are set; a mixed pair also works.
function storeEnv(env) {
  const e = env || {};
  return {
    url: String(e.UPSTASH_REDIS_REST_URL || e.KV_REST_API_URL || '').trim(),
    token: String(e.UPSTASH_REDIS_REST_TOKEN || e.KV_REST_API_TOKEN || '').trim(),
  };
}
function storeConfigured(env) {
  const { url, token } = storeEnv(env);
  if (!url || !token) return false;
  try {
    const parsed = new URL(url);
    const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    return parsed.protocol === 'https:' || (local && parsed.protocol === 'http:');
  } catch (e) { return false; }
}
function hashUid(uid) {
  return crypto.createHash('sha256').update(String(uid || '')).digest('hex').slice(0, 32);
}
function safePart(v, max) {
  return String(v || '').replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, max || 96);
}
function storeError(code, message) {
  return Object.assign(new Error(message), { status: 503, code });
}

function createStore(deps) {
  const d = deps || {};
  const env = d.env || process.env;
  const fetchImpl = d.fetch || global.fetch;
  const timeoutMs = d.timeoutMs || STORE_TIMEOUT_MS;
  const now = d.now || (() => Date.now());
  const configured = storeConfigured(env);
  const network = networkOf(env);
  const resolved = storeEnv(env);
  const baseUrl = configured ? resolved.url.replace(/\/+$/, '') : null;
  const token = configured ? resolved.token : null;
  const prefix = `foundit:v1:${network}`;

  async function request(path, body) {
    if (!configured) return null;
    if (typeof fetchImpl !== 'function') throw storeError('store_unavailable', 'Server store is unavailable.');
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (ctrl) { try { ctrl.abort(); } catch (e) { /* ignore */ } }
        reject(storeError('store_timeout', 'Server store timed out.'));
      }, timeoutMs);
    });
    try {
      const res = await Promise.race([
        Promise.resolve(fetchImpl(`${baseUrl}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl ? ctrl.signal : undefined,
        })),
        timeout,
      ]);
      const data = res && typeof res.json === 'function' ? await res.json().catch(() => null) : null;
      if (!res || !res.ok || !data || data.error) {
        throw storeError('store_unavailable', 'Server store is unavailable.');
      }
      return data;
    } catch (e) {
      if (e && (e.code === 'store_timeout' || e.code === 'store_unavailable')) throw e;
      if (e && e.name === 'AbortError') throw storeError('store_timeout', 'Server store timed out.');
      throw storeError('store_unavailable', 'Server store is unavailable.');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const store = {
    configured,
    network,
    prefix,
    now,
    status() {
      return {
        configured,
        provider: configured ? 'upstash-redis-rest' : null,
        mode: configured ? 'redis' : 'logs-only',
        network,
      };
    },
    key(...parts) { return [prefix, ...parts.map(p => safePart(p))].join(':'); },
    async command(...args) {
      if (!configured) return null;
      const data = await request('', args.map(a => String(a)));
      return data.result;
    },
    async pipeline(commands) {
      if (!configured) return null;
      const data = await request('/pipeline', commands.map(c => c.map(a => String(a))));
      if (!Array.isArray(data)) throw storeError('store_unavailable', 'Server store is unavailable.');
      if (data.some(r => r && r.error)) throw storeError('store_unavailable', 'Server store is unavailable.');
      return data.map(r => (r ? r.result : null));
    },
    async getJSON(key) {
      if (!configured) return null;
      const raw = await store.command('GET', key);
      if (raw === null || raw === undefined) return null;
      try { return JSON.parse(raw); } catch (e) { return null; }
    },
    async setJSON(key, record) {
      if (!configured) return false;
      await store.command('SET', key, JSON.stringify(record));
      return true;
    },
    // Write a JSON record plus its set indexes in one pipeline.
    async putRecord(key, record, indexKeys) {
      if (!configured) return false;
      const commands = [['SET', key, JSON.stringify(record)]];
      for (const idx of indexKeys || []) commands.push(['SADD', idx, key]);
      await store.pipeline(commands);
      return true;
    },
    async listIndex(indexKey) {
      if (!configured) return [];
      const members = await store.command('SMEMBERS', indexKey);
      return Array.isArray(members) ? members.map(String) : [];
    },
    async listRecords(indexKey) {
      if (!configured) return [];
      const keys = await store.listIndex(indexKey);
      if (!keys.length) return [];
      const values = await store.command('MGET', ...keys);
      const out = [];
      for (const raw of Array.isArray(values) ? values : []) {
        if (!raw) continue;
        try { out.push(JSON.parse(raw)); } catch (e) { /* skip corrupt record */ }
      }
      return out;
    },
    async indexCount(indexKey) {
      if (!configured) return null;
      const n = Number(await store.command('SCARD', indexKey));
      return Number.isFinite(n) ? n : null;
    },
  };
  return store;
}

// ---- Refund/payout queue -------------------------------------------------
// One record per idempotencyKey. `uid` is the payout recipient and is
// server-only: it stays in Redis so a retry can pay the right Pioneer,
// and is stripped by publicQueueRecord for client/admin output.
function queueKey(store, id) { return store.key('queue', safePart(id, 96)); }
function queueIndexKeys(store, record) {
  const keys = [store.key('index', 'queue'), store.key('index', 'queue-status', record.status)];
  if (record.uid) keys.push(store.key('index', 'queue-recipient', hashUid(record.uid)));
  if (record.itemId) keys.push(store.key('index', 'queue-item', safePart(record.itemId)));
  return keys;
}
function publicQueueRecord(record) {
  if (!record) return null;
  return {
    id: record.id || null,
    kind: record.kind || null,
    status: record.status || null,
    attempts: Number(record.attempts) || 0,
    amount: Number.isFinite(Number(record.amount)) ? Number(record.amount) : null,
    itemId: record.itemId || null,
    tagCode: record.tagCode || record.itemId || null,
    paymentId: record.paymentId || null,
    payoutPaymentId: record.payoutPaymentId || null,
    refundPaymentId: record.payoutPaymentId || null,
    txid: record.txid || null,
    network: record.network || null,
    code: record.code || null,
    createdAt: record.createdAt || null,
    updatedAt: record.updatedAt || null,
    lastAttemptAt: record.lastAttemptAt || null,
    sentAt: record.sentAt || null,
  };
}
async function getQueueRecord(store, id) {
  if (!store || !store.configured) return null;
  return store.getJSON(queueKey(store, id));
}
// Idempotent enqueue: SET NX claims the idempotencyKey; a repeat call with
// the same recipient/amount/item returns the existing record untouched, a
// repeat with different money details is a conflict (never silently pay).
async function enqueueQueueRecord(store, input) {
  if (!store || !store.configured) return { stored: false, created: false, record: null, code: 'store_not_configured' };
  const at = new Date(store.now()).toISOString();
  const record = {
    id: safePart(input.id, 96),
    kind: safePart(input.kind || 'payout', 64),
    status: 'pending',
    attempts: 0,
    amount: Number(input.amount),
    itemId: input.itemId ? String(input.itemId).slice(0, 96) : null,
    tagCode: input.tagCode ? String(input.tagCode).slice(0, 32) : (input.itemId ? String(input.itemId).slice(0, 96) : null),
    paymentId: input.paymentId ? String(input.paymentId).slice(0, 128) : null,
    payoutPaymentId: null,
    txid: null,
    network: input.network || store.network,
    code: input.code || null,
    uid: input.uid ? String(input.uid) : null,
    createdAt: at,
    updatedAt: at,
    lastAttemptAt: null,
    sentAt: null,
  };
  const key = queueKey(store, record.id);
  const claimed = await store.command('SET', key, JSON.stringify(record), 'NX');
  if (claimed === 'OK') {
    const indexes = queueIndexKeys(store, record);
    if (indexes.length) await store.pipeline(indexes.map(idx => ['SADD', idx, key]));
    return { stored: true, created: true, record };
  }
  const existing = await store.getJSON(key);
  if (!existing) throw storeError('store_unavailable', 'Server store is unavailable.');
  const sameMoney = String(existing.uid || '') === String(record.uid || '') &&
    Math.abs(Number(existing.amount) - record.amount) <= 1e-7 &&
    String(existing.itemId || '') === String(record.itemId || '') &&
    String(existing.kind || '') === String(record.kind || '');
  if (!sameMoney) {
    throw Object.assign(new Error('Idempotency key already used for a different payout. Refusing to pay twice.'),
      { status: 409, code: 'queue_idempotency_conflict' });
  }
  // Backfill indexes in case the first enqueue died between SET and SADD.
  const indexes = queueIndexKeys(store, existing);
  if (indexes.length) await store.pipeline(indexes.map(idx => ['SADD', idx, key]));
  return { stored: true, created: false, record: existing };
}
async function updateQueueRecord(store, id, patch, opts) {
  if (!store || !store.configured) return { stored: false, record: null, code: 'store_not_configured' };
  const key = queueKey(store, id);
  const existing = await store.getJSON(key);
  if (!existing) return { stored: false, record: null, code: 'queue_record_not_found' };
  const at = new Date(store.now()).toISOString();
  const next = Object.assign({}, existing, patch || {}, { id: existing.id, uid: existing.uid, updatedAt: at });
  if (opts && opts.incrementAttempt) {
    next.attempts = (Number(existing.attempts) || 0) + 1;
    next.lastAttemptAt = at;
  }
  if (next.status === 'sent' && !next.sentAt) next.sentAt = at;
  const commands = [['SET', key, JSON.stringify(next)]];
  if (existing.status !== next.status) {
    commands.push(['SREM', store.key('index', 'queue-status', existing.status), key]);
  }
  for (const idx of queueIndexKeys(store, next)) commands.push(['SADD', idx, key]);
  await store.pipeline(commands);
  return { stored: true, record: next };
}
async function queueCounts(store) {
  if (!store || !store.configured) {
    return { total: null, byStatus: { pending: null, blocked: null, sent: null }, code: 'store_not_configured' };
  }
  const [total, pending, blocked, sent] = await Promise.all([
    store.indexCount(store.key('index', 'queue')),
    store.indexCount(store.key('index', 'queue-status', 'pending')),
    store.indexCount(store.key('index', 'queue-status', 'blocked')),
    store.indexCount(store.key('index', 'queue-status', 'sent')),
  ]);
  return { total, byStatus: { pending, blocked, sent }, code: null };
}
async function listQueueForRecipient(store, uid, kind) {
  if (!store || !store.configured || !uid) return [];
  const records = await store.listRecords(store.key('index', 'queue-recipient', hashUid(uid)));
  return records
    .filter(r => r && String(r.uid || '') === String(uid) && (!kind || r.kind === kind))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

module.exports = {
  createStore, storeConfigured, storeEnv, networkOf, hashUid, safePart,
  queueKey, publicQueueRecord, getQueueRecord, enqueueQueueRecord,
  updateQueueRecord, queueCounts, listQueueForRecipient,
  STORE_TIMEOUT_MS, QUEUE_STATUSES,
};
