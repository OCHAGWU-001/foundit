'use strict';
// Cross-device records (21 Dec 2026): tags, found reports and own refunds
// in the optional Upstash store (api/_store.js), so a tag created on one
// device can be found on another and the finder reward can be paid to the
// finder who actually reported it.
//
// Privacy rules enforced here:
// - Every endpoint verifies the Pi access token server-side via GET /me;
//   ownerUid/finderUid come from Pi, never from the request body.
// - Uids live only inside server records. No response (owner, finder,
//   public or admin) contains a uid or username; the finder sees only the
//   public tag view, the owner sees only coarse city + message + handover.
// - Coarse city only: digits / street-address words / coordinates are
//   rejected, and finder messages keep the ransom screening from logic.js.
// - Logs-only fallback: with no store configured, writes return
//   stored:false (client keeps its local/demo copy) and reads return empty
//   lists — nothing pretends to be synced.
const crypto = require('crypto');
const L = require('../logic');
const {
  createStore, hashUid, safePart, publicQueueRecord,
  enqueueQueueRecord, updateQueueRecord, listQueueForRecipient, withStoreLock,
  getPayoutAddress, setPayoutAddress,
} = require('./_store');
const { rateLimited, tooMany, bodyRejected } = require('./_pi');
// Abuse caps (shared free Redis): bounded tags per owner and finder
// reports per tag keep indexes/responses finite. Generous vs real use.
const MAX_TAGS_PER_OWNER = 100;
const MAX_REPORTS_PER_TAG = 20;
const { emitAdminAlert } = require('./_admin');

const HANDOVER_OPTIONS = [
  'Public place / staff desk', 'Police / lost-property office',
  'Hotel / airport desk', 'Courier arranged by owner',
];
const TAG_STATUSES = ['active', 'paused', 'found', 'handover', 'returned', 'rewarded', 'revoked'];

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
function queryOf(req) {
  try {
    if (req.query && typeof req.query === 'object') return req.query;
    return Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams.entries());
  } catch (e) { return {}; }
}
function coarseCityError(city) {
  const c = String(city || '').trim();
  if (c.length < 2) return 'City (coarse location only) is required.';
  if (c.length > 60) return 'City only — no street address, for your safety.';
  if (/\d/.test(c) || /@/.test(c) ||
      /\b(street|st\.|road|rd\.|avenue|ave\.|lane|drive|house|flat|apartment|block|plot|gps|coordinates?)\b/i.test(c)) {
    return 'City only — no street address, house number or GPS, for your safety.';
  }
  return null;
}
function tagKey(store, code) { return store.key('tag', L.normaliseCode(code)); }
function reportKey(store, id) { return store.key('report', safePart(id, 96)); }
function ownerTagView(tag) {
  if (!tag) return null;
  return {
    id: tag.id, code: tag.code, itemType: tag.itemType, label: tag.label,
    reward: tag.reward, status: tag.status, demo: false, server: true,
    funded: Boolean(tag.funded),
    funding: tag.funding ? {
      paymentId: tag.funding.paymentId || null, txid: tag.funding.txid || null,
      amount: tag.funding.amount || null, network: tag.funding.network || null,
      verified: Boolean(tag.funding.verified),
      completionPending: Boolean(tag.funding.completionPending),
    } : null,
    foundReport: tag.foundReport ? {
      reportId: tag.foundReport.reportId || null, city: tag.foundReport.city,
      message: tag.foundReport.message, handover: tag.foundReport.handover,
      at: tag.foundReport.at || null,
    } : null,
    rewardStatus: tag.rewardStatus || null,
    rewardCode: tag.rewardCode || null,
    createdAt: tag.createdAt || null, updatedAt: tag.updatedAt || null,
  };
}
function reportView(report, role) {
  if (!report) return null;
  // Allowlist: finderUid/ownerUid and the finder's voluntary private
  // payoutAddress never leave the server. The finder themself only sees
  // that an address is on file; the owner sees coarse city/message only.
  const view = {
    id: report.id, tagCode: report.tagCode, city: report.city,
    message: report.message, handover: report.handover,
    status: report.status, role: role || null,
    createdAt: report.createdAt || null, updatedAt: report.updatedAt || null,
  };
  if (role === 'finder') view.payoutAddressSet = Boolean(report.payoutAddress);
  return view;
}
async function loadTag(ctx, code) {
  if (!ctx.store.configured) return null;
  return ctx.store.getJSON(tagKey(ctx.store, code));
}
function tagIndexes(ctx, tag) {
  // Owner index only; the old global tags set was write-only growth.
  return tag.ownerUid ? [ctx.store.key('index', 'owner-tags', hashUid(tag.ownerUid))] : [];
}
async function saveTag(ctx, tag) {
  return ctx.store.putRecord(tagKey(ctx.store, tag.code), tag, tagIndexes(ctx, tag));
}
async function verifyFundingPayment(ctx, me, code, reward, paymentId) {
  const payment = await ctx.pi(`/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
  if (payment.direction !== 'user_to_app') throw Object.assign(new Error('Not a user-to-app payment'), { status: 400 });
  if (String(payment.user_uid) !== String(me.uid)) throw Object.assign(new Error('Payment belongs to a different user'), { status: 403 });
  if (!payment.metadata || payment.metadata.kind !== 'reward_escrow' ||
      L.normaliseCode(payment.metadata.tagCode || '') !== code) {
    throw Object.assign(new Error('Payment is not a reward funding payment for this tag'), { status: 400 });
  }
  if (payment.status && (payment.status.cancelled || payment.status.user_cancelled)) {
    throw Object.assign(new Error('Funding payment was cancelled'), { status: 400 });
  }
  const expected = L.fundingAmount(reward);
  if (Math.abs(Number(payment.amount) - expected) > 0.0001) {
    throw Object.assign(new Error('Funding amount must equal reward + 5% fee'), { status: 400 });
  }
  const verified = Boolean(payment.status && payment.status.developer_completed &&
    payment.status.transaction_verified && payment.transaction && payment.transaction.txid);
  return {
    paymentId, txid: (payment.transaction && payment.transaction.txid) || null,
    amount: Number(payment.amount), network: ctx.store.network,
    verified, completionPending: !verified,
  };
}

// GET /api/tags            -> own tags (auth) for cross-device merge
// GET /api/tags?code=FI-.. -> public finder view only (no auth, no personal data)
// POST /api/tags           -> create/update own tag (auth); verifies the
//                             funding payment server-side when paymentId given
// POST /api/tags {action:'update',code,status} / {action:'delete',code}
function makeTagsHandler(depsOverride) {
  return async (req, res) => {
    const ctx = depsOf(depsOverride);
    try {
      if (req.method === 'GET') {
        const q = queryOf(req);
        if (q.code) {
          // Unauthenticated QR lookup: rate-limit enumeration/quota burn.
          if (rateLimited(req, 'tags-public', 120, 60000)) return tooMany(res);
          const code = L.normaliseCode(q.code);
          if (!L.isValidCode(code)) return ctx.json(res, 400, { error: 'Enter a valid tag code like FI-ABC234.' });
          if (!ctx.store.configured) return ctx.json(res, 200, { ok: true, stored: false, code: 'store_not_configured', tag: null });
          const tag = await loadTag(ctx, code);
          if (!tag || tag.deletedAt) return ctx.json(res, 404, { error: 'Tag not found. Check the code, or hand the item to police / lost-property office.' });
          // Public view only (no personal data): short CDN cache absorbs
          // repeat QR scans; status changes still apply server-side on
          // report/confirm, which always read fresh.
          return ctx.json(res, 200, { ok: true, stored: true, tag: L.publicTagView(tag) },
            { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60' });
        }
        if (rateLimited(req, 'tags', 120, 60000)) return tooMany(res);
        const me = await requireMe(req, res, ctx); if (!me) return undefined;
        if (!ctx.store.configured) return ctx.json(res, 200, { ok: true, stored: false, code: 'store_not_configured', tags: [] });
        const records = await ctx.store.listRecords(ctx.store.key('index', 'owner-tags', hashUid(me.uid)));
        const tags = records
          .filter(t => t && String(t.ownerUid || '') === String(me.uid) && !t.deletedAt)
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
          .map(ownerTagView);
        return ctx.json(res, 200, { ok: true, stored: true, tags });
      }
      if (req.method !== 'POST') return ctx.json(res, 405, { error: 'GET or POST only' });
      if (rateLimited(req, 'tags', 120, 60000)) return tooMany(res);
      if (bodyRejected(req, res)) return undefined;
      const me = await requireMe(req, res, ctx); if (!me) return undefined;
      const body = req.body || {};
      if (body.action && !['update', 'delete'].includes(body.action)) {
        return ctx.json(res, 400, { error: 'Unknown action.' });
      }
      const code = L.normaliseCode(body.code || '');
      if (!L.isValidCode(code)) return ctx.json(res, 400, { error: 'Enter a valid tag code like FI-ABC234.' });
      let existing = ctx.store.configured ? await loadTag(ctx, code) : null;
      if (existing && String(existing.ownerUid || '') !== String(me.uid)) {
        return ctx.json(res, 409, { error: 'That tag code is already registered. Create a new tag code.' });
      }
      const at = new Date(ctx.now()).toISOString();

      if (body.action === 'delete') {
        if (!ctx.store.configured) return ctx.json(res, 202, { ok: true, stored: false, code: 'store_not_configured', deleted: false });
        if (!existing || existing.deletedAt) return ctx.json(res, 200, { ok: true, stored: true, deleted: true, alreadyDeleted: true });
        const fresh = await loadTag(ctx, code);
        if (!fresh || fresh.deletedAt) return ctx.json(res, 200, { ok: true, stored: true, deleted: true, alreadyDeleted: true });
        if (!['paused', 'revoked'].includes(fresh.status) || fresh.foundReport) {
          return ctx.json(res, 409, { error: 'Only a paused/revoked tag with no finder report can be deleted.' });
        }
        fresh.deletedAt = at; fresh.updatedAt = at;
        await saveTag(ctx, fresh);
        // Free the owner-index slot (tombstone record itself is kept so
        // the printed QR code can never be re-registered by someone else).
        await ctx.store.command('SREM',
          ctx.store.key('index', 'owner-tags', hashUid(me.uid)), tagKey(ctx.store, code)).catch(() => {});
        return ctx.json(res, 200, { ok: true, stored: true, deleted: true });
      }
      if (body.action === 'update') {
        if (!ctx.store.configured) return ctx.json(res, 202, { ok: true, stored: false, code: 'store_not_configured', tag: null });
        if (!existing || existing.deletedAt) return ctx.json(res, 404, { error: 'Tag not found on the server yet.' });
        const fresh = await loadTag(ctx, code);
        if (!fresh || fresh.deletedAt) return ctx.json(res, 404, { error: 'Tag not found on the server yet.' });
        existing = fresh;
        const status = String(body.status || '');
        if (status && !TAG_STATUSES.includes(status)) return ctx.json(res, 400, { error: 'Unknown tag status.' });
        if (status === 'rewarded' || status === 'returned') {
          return ctx.json(res, 409, { error: 'Returned/rewarded is set only by owner-confirmed handover.' });
        }
        if (status && status !== existing.status) {
          if (existing.status === 'rewarded' || existing.status === 'revoked') {
            return ctx.json(res, 409, { error: `A ${existing.status} tag cannot change status.` });
          }
          existing.status = status;
        }
        existing.updatedAt = at;
        await saveTag(ctx, existing);
        return ctx.json(res, 200, { ok: true, stored: true, tag: ownerTagView(existing) });
      }

      // Create / upsert. Client fields are allowlisted; ownerUid is Pi's.
      const candidate = {
        itemType: String(body.itemType || ''), label: String(body.label || '').trim(),
        reward: Number(body.reward),
      };
      const v = L.validateTag(candidate);
      if (!v.ok) return ctx.json(res, 400, { error: v.errors.join(' ') });
      if (existing && !existing.deletedAt && (existing.funded || existing.foundReport) &&
          Math.abs(Number(existing.reward) - candidate.reward) > 1e-9) {
        return ctx.json(res, 409, { error: 'Reward cannot change after funding or a finder report.' });
      }
      if (!existing && ctx.store.configured) {
        // Cap check before funding verification: never let an owner fund
        // a tag that then cannot be registered.
        const owned = await ctx.store.indexCount(
          ctx.store.key('index', 'owner-tags', hashUid(me.uid)));
        if (owned !== null && owned >= MAX_TAGS_PER_OWNER) {
          return ctx.json(res, 429, { error: 'Tag limit reached for this account.', code: 'tag_limit' });
        }
      }
      let funding = existing && existing.funding ? existing.funding : null;
      const paymentId = body.paymentId || (body.funding && body.funding.paymentId) || null;
      if (paymentId && !/^[A-Za-z0-9_-]{1,128}$/.test(String(paymentId))) {
        return ctx.json(res, 400, { error: 'valid paymentId required' });
      }
      if (paymentId) funding = await verifyFundingPayment(ctx, me, code, candidate.reward, String(paymentId));
      if (existing && ctx.store.configured) {
        // Reload so a finder report/status change during the Pi funding
        // check is preserved, not overwritten by the stale copy.
        const fresh = await loadTag(ctx, code);
        if (fresh && String(fresh.ownerUid || '') === String(me.uid) && !fresh.deletedAt) {
          if ((fresh.funded || fresh.foundReport) &&
              Math.abs(Number(fresh.reward) - candidate.reward) > 1e-9) {
            return ctx.json(res, 409, { error: 'Reward cannot change after funding or a finder report.' });
          }
          existing = fresh;
          if (!paymentId && fresh.funding) funding = fresh.funding;
        }
      }
      const tag = {
        id: existing ? existing.id : (safePart(body.id || `t-${ctx.now()}`, 64) || `t-${ctx.now()}`),
        code, ownerUid: String(me.uid),
        itemType: candidate.itemType, label: candidate.label, reward: candidate.reward,
        status: existing && !existing.deletedAt ? existing.status : 'active',
        funding, funded: Boolean(funding && funding.verified),
        foundReport: existing ? existing.foundReport || null : null,
        latestReportId: existing ? existing.latestReportId || null : null,
        rewardStatus: existing ? existing.rewardStatus || null : null,
        rewardCode: existing ? existing.rewardCode || null : null,
        createdAt: existing ? existing.createdAt : at, updatedAt: at, deletedAt: null,
      };
      if (!ctx.store.configured) {
        return ctx.json(res, 202, { ok: true, stored: false, code: 'store_not_configured', tag: ownerTagView(tag) });
      }
      if (!existing) {
        // NX claim: a concurrent creator of the same code loses cleanly
        // instead of overwriting (or being overwritten by) this record.
        const claimed = await ctx.store.createRecordNX(
          tagKey(ctx.store, code), tag, tagIndexes(ctx, tag));
        if (!claimed) {
          return ctx.json(res, 409, { error: 'That tag code is already registered. Create a new tag code.' });
        }
        return ctx.json(res, 201, { ok: true, stored: true, tag: ownerTagView(tag) });
      }
      await saveTag(ctx, tag);
      return ctx.json(res, 200, { ok: true, stored: true, tag: ownerTagView(tag) });
    } catch (e) { return ctx.json(res, e.status || 500, { error: e.message, code: e.code || undefined }); }
  };
}

// POST /api/found-reports -> authenticated finder report; captures finderUid
// GET  /api/found-reports -> reports on my tags + reports I submitted
function makeFoundReportsHandler(depsOverride) {
  return async (req, res) => {
    const ctx = depsOf(depsOverride);
    try {
      if (rateLimited(req, req.method === 'POST' ? 'found-reports-post' : 'found-reports', 30, 60000)) return tooMany(res);
      if (req.method === 'POST' && bodyRejected(req, res)) return undefined;
      const me = await requireMe(req, res, ctx); if (!me) return undefined;
      if (req.method === 'GET') {
        if (!ctx.store.configured) return ctx.json(res, 200, { ok: true, stored: false, code: 'store_not_configured', reports: [] });
        const [asOwner, asFinder] = await Promise.all([
          ctx.store.listRecords(ctx.store.key('index', 'owner-reports', hashUid(me.uid))),
          ctx.store.listRecords(ctx.store.key('index', 'finder-reports', hashUid(me.uid))),
        ]);
        const byId = new Map();
        for (const r of asOwner) if (r && String(r.ownerUid || '') === String(me.uid)) byId.set(r.id, reportView(r, 'owner'));
        for (const r of asFinder) if (r && String(r.finderUid || '') === String(me.uid) && !byId.has(r.id)) byId.set(r.id, reportView(r, 'finder'));
        const reports = [...byId.values()]
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        return ctx.json(res, 200, { ok: true, stored: true, reports });
      }
      if (req.method !== 'POST') return ctx.json(res, 405, { error: 'GET or POST only' });
      const body = req.body || {};
      const code = L.normaliseCode(body.code || body.tagCode || '');
      const city = String(body.city || '').trim();
      const message = String(body.message || '').trim().slice(0, 1000);
      const handover = HANDOVER_OPTIONS.includes(body.handover) ? body.handover : HANDOVER_OPTIONS[0];
      const v = L.validateFoundReport({ code, city, message });
      if (!v.ok) return ctx.json(res, 400, { error: v.errors.join(' ') });
      // Optional voluntary PUBLIC payout address for manual payout while
      // Pi outgoing approval is blocked. Private/admin only; a seed or
      // malformed value is rejected and never stored or echoed.
      const addressError = L.payoutAddressError(body.payoutAddress);
      if (addressError) return ctx.json(res, 400, { error: addressError, code: 'invalid_payout_address' });
      const payoutAddress = body.payoutAddress ? String(body.payoutAddress).trim() : null;
      const cityError = coarseCityError(city);
      if (cityError) return ctx.json(res, 400, { error: cityError });
      if (!ctx.store.configured) {
        // Honest logs-only fallback: the finder is verified but their uid
        // cannot be captured durably, so no reward can be promised yet.
        return ctx.json(res, 202, { ok: true, stored: false, finderCaptured: false,
          code: 'store_not_configured', tagCode: code,
          note: 'Server storage is not configured yet, so this report was not relayed or stored. Keep the item safe and try again later, or hand it to police / lost-property office.' });
      }
      const tag = await loadTag(ctx, code);
      if (!tag || tag.deletedAt) return ctx.json(res, 404, { error: 'Tag not found. Check the code, or hand the item to police / lost-property office.' });
      if (String(tag.ownerUid || '') === String(me.uid)) {
        return ctx.json(res, 400, { error: 'This is your own tag — a finder report from the owner cannot earn the reward.' });
      }
      if (['paused', 'revoked', 'rewarded', 'handover', 'returned'].includes(tag.status)) {
        return ctx.json(res, 409, { error: `This tag is ${tag.status}. Please hand the item to police / lost-property office.` });
      }
      const at = new Date(ctx.now()).toISOString();
      // One report per finder per tag: id no longer includes city/message,
      // so rewording cannot spam the owner or repeatedly overwrite the
      // latest-reporter slot that the reward pays.
      const id = 'report-' + crypto.createHash('sha256')
        .update(`${me.uid}|${code}`).digest('hex').slice(0, 20);
      const existing = await ctx.store.getJSON(reportKey(ctx.store, id));
      if (existing) {
        // Duplicate report: still let the finder add/correct their
        // voluntary payout address (private fields only).
        if (payoutAddress && payoutAddress !== existing.payoutAddress) {
          existing.payoutAddress = payoutAddress;
          existing.updatedAt = at;
          await ctx.store.setJSON(reportKey(ctx.store, id), existing).catch(() => {});
          await setPayoutAddress(ctx.store, me.uid, payoutAddress).catch(() => {});
        }
        return ctx.json(res, 200, { ok: true, stored: true, finderCaptured: true, duplicate: true, report: reportView(existing, 'finder') });
      }
      const reportCount = await ctx.store.indexCount(ctx.store.key('index', 'tag-reports', code));
      if (reportCount !== null && reportCount >= MAX_REPORTS_PER_TAG) {
        return ctx.json(res, 429, { error: 'This tag already has many finder reports. Please hand the item to police / lost-property office.', code: 'report_limit' });
      }
      const report = {
        id, tagCode: code, finderUid: String(me.uid), ownerUid: String(tag.ownerUid || ''),
        city, message, handover, status: 'submitted', createdAt: at, updatedAt: at,
        payoutAddress,
      };
      if (payoutAddress) {
        await setPayoutAddress(ctx.store, me.uid, payoutAddress).catch(() => {});
      }
      await ctx.store.putRecord(reportKey(ctx.store, id), report, [
        ctx.store.key('index', 'tag-reports', code),
        ctx.store.key('index', 'owner-reports', hashUid(tag.ownerUid)),
        ctx.store.key('index', 'finder-reports', hashUid(me.uid)),
      ]);
      // Merge onto a fresh copy: a stale save must not resurrect a tag
      // that was paused/revoked/rewarded after the first load.
      const fresh = await loadTag(ctx, code);
      if (!fresh || fresh.deletedAt ||
          ['paused', 'revoked', 'rewarded', 'handover', 'returned'].includes(fresh.status)) {
        return ctx.json(res, 409, { error: 'This tag is no longer accepting finder reports. Please hand the item to police / lost-property office.' });
      }
      fresh.foundReport = { reportId: id, city, message, handover, at };
      fresh.latestReportId = id;
      if (fresh.status === 'active') fresh.status = 'found';
      fresh.updatedAt = at;
      await saveTag(ctx, fresh);
      return ctx.json(res, 201, { ok: true, stored: true, finderCaptured: true, report: reportView(report, 'finder') });
    } catch (e) { return ctx.json(res, e.status || 500, { error: e.message, code: e.code || undefined }); }
  };
}

// POST /api/handover/confirm -> verified owner confirms return; reward is
// paid automatically to the captured finderUid via the A2U engine, queued
// idempotently. Blocked outgoing wallet = pending_blocked, never fake-sent.
function makeConfirmHandoverHandler(depsOverride) {
  return async (req, res) => {
    const ctx = depsOf(depsOverride);
    const { d, env, store } = ctx;
    if (req.method !== 'POST') return ctx.json(res, 405, { error: 'POST only' });
    if (rateLimited(req, 'handover-confirm', 30, 60000)) return tooMany(res);
    if (bodyRejected(req, res)) return undefined;
    try {
      const me = await requireMe(req, res, ctx); if (!me) return undefined;
      const body = req.body || {};
      const code = L.normaliseCode(body.code || body.tagCode || '');
      if (!L.isValidCode(code)) return ctx.json(res, 400, { error: 'Enter a valid tag code like FI-ABC234.' });
      if (!store.configured) {
        return ctx.json(res, 202, { ok: true, stored: false, payoutSent: false,
          status: 'pending_blocked', code: 'store_not_configured', tagCode: code,
          note: 'Server storage is not configured yet, so the finder reward cannot be captured or queued. Nothing was paid.' });
      }
      const tag = await loadTag(ctx, code);
      if (!tag || tag.deletedAt) return ctx.json(res, 404, { error: 'Tag not found on the server.' });
      if (String(tag.ownerUid || '') !== String(me.uid)) {
        return ctx.json(res, 403, { error: 'Only the tag owner can confirm handover.' });
      }
      const reportId = body.reportId || tag.latestReportId ||
        (tag.foundReport && tag.foundReport.reportId) || null;
      if (reportId && !/^[A-Za-z0-9_-]{1,96}$/.test(String(reportId))) {
        return ctx.json(res, 400, { error: 'valid reportId required' });
      }
      if (!reportId) {
        return ctx.json(res, 409, { ok: true, payoutSent: false, status: 'pending_blocked',
          code: 'finder_report_missing', tagCode: code,
          note: 'No finder report is stored for this tag yet, so there is no finder to pay.' });
      }
      const report = await store.getJSON(reportKey(store, reportId));
      if (!report || report.tagCode !== code) return ctx.json(res, 404, { error: 'Finder report not found for this tag.' });
      if (!report.finderUid) {
        await emitAdminAlert('payout_pending', { app: 'FoundIt', amount: tag.reward,
          paymentId: tag.funding && tag.funding.paymentId, code: 'finder_uid_not_captured',
          network: store.network, kind: 'reward_payout' },
          d.alertDeps || { env }).catch(() => {});
        return ctx.json(res, 202, { ok: true, stored: true, payoutSent: false,
          status: 'pending_blocked', code: 'finder_uid_not_captured', tagCode: code,
          note: 'The finder has not signed in with Pi yet, so their reward cannot be sent. Ask them to sign in and report again.' });
      }
      if (!tag.funded) {
        return ctx.json(res, 202, { ok: true, stored: true, payoutSent: false,
          status: 'pending_blocked', code: 'tag_not_funded', tagCode: code,
          note: 'This tag has no verified Pi funding payment, so the reward cannot be released yet.' });
      }
      const amount = Number(tag.reward);
      // One reward per tag, ever: keying by tag (not report) means a
      // second/late finder report can never trigger a second reward
      // payout for the same item, even if tag state races.
      const idempotencyKey = safePart(`reward-${code}`, 64);
      return await withStoreLock(store, 'payout', async () => {
      let queued = null;
      try {
        queued = await enqueueQueueRecord(store, {
          id: idempotencyKey, kind: 'reward_payout', amount, itemId: code, tagCode: code,
          paymentId: tag.funding && tag.funding.paymentId, network: store.network,
          uid: String(report.finderUid),
          payoutAddress: report.payoutAddress ||
            await getPayoutAddress(store, report.finderUid),
        });
      } catch (e) {
        if (e.code === 'queue_idempotency_conflict') throw e;
        queued = { stored: false, record: null, code: e.code || 'store_unavailable' };
      }
      if (queued.record && queued.record.status === 'manual_sent') {
        // Paid manually from the receiving (WRP) wallet: terminal, the
        // automatic payout must never execute for this tag again.
        if (tag.status !== 'rewarded') {
          const at = new Date(ctx.now()).toISOString();
          tag.status = 'rewarded'; tag.rewardStatus = 'reward_paid_manual';
          tag.rewardCode = null; tag.updatedAt = at;
          report.status = 'rewarded'; report.updatedAt = at;
          await saveTag(ctx, tag).catch(() => {});
          await store.setJSON(reportKey(store, report.id), report).catch(() => {});
        }
        return ctx.json(res, 200, { ok: true, stored: true, payoutSent: true,
          alreadySent: true, paidManual: true,
          status: 'reward_paid_manual', tagCode: code, amount,
          txid: queued.record.txid, queue: publicQueueRecord(queued.record),
          note: 'Finder reward was paid manually. It cannot be paid twice.' });
      }
      if (queued.record && queued.record.status === 'sent') {
        return ctx.json(res, 200, { ok: true, stored: true, payoutSent: true, alreadySent: true,
          status: 'reward_sent', tagCode: code, amount,
          payoutPaymentId: queued.record.payoutPaymentId, txid: queued.record.txid,
          queue: publicQueueRecord(queued.record) });
      }
      if (queued.stored) {
        await updateQueueRecord(store, idempotencyKey, { status: 'pending', code: null },
          { incrementAttempt: true }).catch(() => {});
      }
      const alert = (event, extra) => emitAdminAlert(event, Object.assign({
        app: 'FoundIt', amount, paymentId: tag.funding && tag.funding.paymentId,
        network: store.network, kind: 'reward_payout',
      }, extra || {}), d.alertDeps || { env }).catch(() => {});
      try {
        const execute = d.executePayout || require('./_a2u').executePayoutSerialized;
        const payoutDeps = d.payoutDeps || { pi: ctx.pi, stellar: require('@stellar/stellar-sdk'), env };
        const result = await execute({
          config: { itemField: 'tagCode', kind: 'reward_payout', memoLabel: 'FoundIt reward' },
          deps: payoutDeps,
          input: { itemId: code, amount, uid: String(report.finderUid), idempotencyKey, kind: 'reward_payout' },
        });
        let queueRecord = null;
        if (queued.stored) {
          const updated = await updateQueueRecord(store, idempotencyKey, {
            status: 'sent', code: 'reward_sent', payoutPaymentId: result.paymentId,
            txid: result.txid, network: result.network || store.network,
          }).catch(() => null);
          queueRecord = updated && updated.record;
        }
        const at = new Date(ctx.now()).toISOString();
        tag.status = 'rewarded'; tag.rewardStatus = 'reward_sent'; tag.rewardCode = null; tag.updatedAt = at;
        report.status = 'rewarded'; report.updatedAt = at;
        await saveTag(ctx, tag).catch(() => {});
        await store.setJSON(reportKey(store, report.id), report).catch(() => {});
        await alert('payout_sent', { refundPaymentId: result.paymentId, code: 'reward_sent',
          network: result.network || store.network });
        return ctx.json(res, 200, { ok: true, stored: queued.stored, payoutSent: true,
          status: 'reward_sent', tagCode: code, amount,
          payoutPaymentId: result.paymentId, txid: result.txid,
          network: result.network || store.network, queue: publicQueueRecord(queueRecord) });
      } catch (e) {
        let queueRecord = null;
        if (queued.stored) {
          const updated = await updateQueueRecord(store, idempotencyKey, {
            status: 'blocked', code: e.code || 'reward_payout_blocked',
            payoutPaymentId: (e.extra && e.extra.paymentId) || null,
            txid: (e.extra && e.extra.txid) || null,
          }).catch(() => null);
          queueRecord = updated && updated.record;
        }
        const at = new Date(ctx.now()).toISOString();
        tag.status = 'returned'; tag.rewardStatus = 'pending_blocked';
        tag.rewardCode = e.code || 'reward_payout_blocked'; tag.updatedAt = at;
        report.status = 'handover_confirmed'; report.updatedAt = at;
        await saveTag(ctx, tag).catch(() => {});
        await store.setJSON(reportKey(store, report.id), report).catch(() => {});
        await alert('payout_pending', { code: e.code || 'reward_payout_blocked' });
        return ctx.json(res, 202, { ok: true, stored: queued.stored, payoutSent: false,
          status: 'pending_blocked', code: e.code || 'reward_payout_blocked', tagCode: code, amount,
          note: `Handover confirmed. Finder reward is queued but not sent yet: ${e.message} Confirming again retries the same queued payout and can never double-pay.`,
          queue: publicQueueRecord(queueRecord) });
      }
      });
    } catch (e) {
      return ctx.json(res, e.status || 500, { ok: false, payoutSent: false,
        status: 'pending_blocked', error: e.message, code: e.code || undefined });
    }
  };
}

// GET /api/payments/refunds -> own refund queue records (auth), uid stripped
function makeOwnRefundsHandler(depsOverride) {
  return async (req, res) => {
    const ctx = depsOf(depsOverride);
    if (req.method !== 'GET') return ctx.json(res, 405, { error: 'GET only' });
    if (rateLimited(req, 'own-refunds', 120, 60000)) return tooMany(res);
    try {
      const me = await requireMe(req, res, ctx); if (!me) return undefined;
      if (!ctx.store.configured) {
        return ctx.json(res, 200, { ok: true, stored: false, code: 'store_not_configured', refunds: [] });
      }
      const records = await listQueueForRecipient(ctx.store, me.uid, 'refund');
      const refunds = records.map(r => Object.assign(publicQueueRecord(r), {
        title: r.tagCode || r.itemId,
        refundStatus: r.status === 'sent' ? 'refund_sent_automatic'
          : r.status === 'manual_sent' ? 'refund_paid_manual'
          : 'requested_pending_operator_payout',
      }));
      return ctx.json(res, 200, { ok: true, stored: true, refunds });
    } catch (e) { return ctx.json(res, e.status || 500, { error: e.message, code: e.code || undefined }); }
  };
}

module.exports = {
  makeTagsHandler, makeFoundReportsHandler, makeConfirmHandoverHandler,
  makeOwnRefundsHandler, ownerTagView, reportView, coarseCityError,
  HANDOVER_OPTIONS, TAG_STATUSES, MAX_TAGS_PER_OWNER, MAX_REPORTS_PER_TAG,
};
