# FoundIt for Pi ◎
**Lost it? A Pioneer finds it.** Global QR lost-and-found: owners tag bags, keys, pets and passport holders; a finder anywhere scans, messages the owner **privately** (no name/phone/address/GPS ever), hands over safely in public, and earns a Pi reward fixed in advance.

Built by **Isaac Ochagwu Ijachi** (@9JA360) — Pi Next Hackathon entry #3 of 3 (deadline 5 Jan 2027 23:59 PST). Codename: PiLost. Public name follows Pi trademark guidance (must not start with "Pi").

- **Repository:** https://github.com/OCHAGWU-001/foundit
- **Live app:** https://foundit-eight-lake.vercel.app (deployed 20 Dec 2026, Vercel Hobby; demo mode labelled outside Pi Browser)

## Why it wins
- **Physical virality:** every printed tag in every airport/taxi/school advertises the app.
- **Privacy moat:** relay, never reveal — QR holds only an opaque code; coarse city only.
- **Anti-extortion by design:** reward funded in Pi in advance, before the tag activates; finder cannot raise price; ransom messages blocked; release only on owner-confirmed handover.
- **KYC trust:** both sides are verified Pioneers — no paper tag can do this.
- Research: [RESEARCH.md](RESEARCH.md) · Pitch/demo: [SUBMISSION.md](SUBMISSION.md)

## Features
Landing, create tag + client-side QR generation + print view, scan deep-link (`?tag=FI-XXXXXX`) + manual code fallback, finder private-message flow with ransom screening, my tags (pause/revoke/handover/confirm-return), Pi SDK auth + U2A reward funding + server approve/complete + cross-device tags/found reports (Upstash store (configured, shared free DB)) + queued automatic refund/finder-reward A2U payout, labelled demo mode outside Pi Browser, privacy/terms, safety guidance. Vanilla JS, mobile-first, low-end Android friendly.

## Run / test
```bash
npm test          # node --test tests/logic.test.js
npm start         # python3 -m http.server 8000 → http://localhost:8000
```
Deploy: Vercel Hobby (`vercel.json` + serverless `api/` ready), subdomain must not start with "pi" (foundit-eight-lake.vercel.app). Env (hosting only, never commit): `PI_API_KEY`, `ADMIN_SECRET`. Production: add `validation-key.txt` from Pi Developer Portal, `sandbox:false` in Pi Browser.

## Status
Built 20 Dec 2026, tests passing. Code public at https://github.com/OCHAGWU-001/foundit. Live https://foundit-eight-lake.vercel.app (20 Dec 2026), not yet entered — next: Developer Portal app, sandbox payment test, Mainnet listing, demo video, submit before deadline.

## Pi Sign-In (web)

Pi Sign-In is enabled in the Pi Developer Console (Production/Mainnet). The web app offers **Sign in with Pi (web)** using the official OAuth implicit flow with username scope only, CSRF state verification, and identity verification via `GET https://api.minepi.com/v2/me`. Registered redirect URI: `https://foundit-eight-lake.vercel.app/signin/callback.html`. Pi Browser SDK authentication (`username` + `payments`) and Pi payments remain available inside Pi Browser; the web sign-in flow is identity-only and never asks for a passphrase.

## Refunds on delete + wallet architecture

Deleting your own paused/revoked tag (with no finder report) requests a refund of the funded amount (reward + 5% fee; Pi network fees already paid cannot be returned). Pi payments cannot be reversed automatically, so the refund is **not instant**: the app verifies your original completed funding payment server-side (`POST /api/payments/refund-request`) and shows the request as **pending operator payout** until the operator pays it back as a separate App-to-User payout. Demo tags need no refund; tags created before payment records were stored show as unverified until the operator checks the original payment. A tag a finder has already reported cannot be delete-refunded, so the finder reward is never orphaned.

Wallets: reward funding (U2A) goes to the app's connected **incoming/receiving wallet**. Finder rewards and refunds (A2U) are signed by the server with the separate **outgoing app wallet** seed, because a personal wallet can only be signed by its owner in Pi Wallet — the server cannot spend from it. The outgoing wallet must be approved by Pi and funded (it does not automatically receive the incoming funds), so rewards/refunds stay pending until that approval + funding are in place (A2U signing/submit/complete code is implemented).

Automatic A2U payout (`POST /api/payments/payout`, admin-guarded): preflight checks the outgoing wallet seed/account/balance before creating anything, then create -> sign locally with `PI_WALLET_SEED` -> submit to Pi Horizon -> complete, with a required `idempotencyKey` so retries resume instead of double-paying. It refuses to sign if Pi's sender is not the configured outgoing wallet. Blockers until live: outgoing wallet Pi approval/connection, funding float in that wallet, and `PI_WALLET_SEED` set per environment (Production=Mainnet, Preview=Testnet). No payout is reported sent unless the chain tx + Pi completion succeed.

Payment smoothness: funding forms lock while a payment is in flight (no concurrent Pi payments), server approve/complete calls retry transient failures and are idempotent for the Pi SDK's ~10s callback retries, an approval hiccup never discards a payment the user then completes in the Pi overlay, and if Pi has already moved on-chain but completion confirmation lags, the item is saved with `completionPending` and completion finishes via the incomplete-payment callback on next sign-in.

## Admin alerts + status (refund/payout monitoring)

Every verified refund request and payout outcome emits one structured server log line in Vercel Logs — search `PI_ADMIN_ALERT` (events `refund_requested`, `refund_pending`, `refund_sent`, `payout_pending`, `payout_sent`). Each line is JSON with only `app`, `amount`, `paymentId`, `code`, `network`, `kind`, `timestamp` — never uid, wallet addresses, seeds, API keys or tokens. In Vercel: project `foundit` → Logs → search `PI_ADMIN_ALERT` (Production = Mainnet, Preview/sandbox deployment = Testnet); filter further with e.g. `refund_pending`.

Optional push alerts: set env `ADMIN_ALERT_WEBHOOK_URL` (Production and Preview separately in Vercel env settings, never committed) to an HTTPS webhook Isaac controls (chat/automation endpoint). The same JSON is POSTed with a 3s timeout; a webhook failure never blocks or changes a refund/payout. Unset = logs only.

Live status snapshot: `GET https://foundit-eight-lake.vercel.app/api/admin/status` (Mainnet) or `GET https://foundit-sandbox.vercel.app/api/admin/status` (Testnet), header `x-admin-secret: <ADMIN_SECRET value>` (value stays in Vercel env / Isaac's hands, never in chat or repo). Returns network, outgoing wallet configured/seed-valid/masked address/balance when Horizon answers, incomplete App-to-User payments count/total/ids/amounts/status, and whether the alert webhook is configured. No secrets, uids or full addresses are returned; without the secret it returns 403.


## Cross-device records, finder capture + payout queue (Upstash, optional)

Tags, found reports and refund/payout queue records can live server-side so a tag created on one device can be found on another: `GET/POST /api/tags` (own tags, public finder view by code, create/update/delete; a funded tag's `paymentId` is verified server-side against Pi before it is marked funded), `GET/POST /api/found-reports` (finder must be signed in with Pi — the server verifies `/me` and captures `finderUid` privately; owner sees only coarse city + message + handover, never name/username/uid), `POST /api/handover/confirm` (verified owner confirms return; reward pays automatically to the captured finder, queued idempotently — blocked outgoing wallet returns `pending_blocked`, never fake-sent), and `GET /api/payments/refunds` (own refund queue for cross-device merge). Refunds and admin payouts queue under the same idempotency key with status (`pending`/`blocked`/`sent`), attempts, amount, item/tag, payment ids, network, blocker code and timestamps. The recipient uid exists only inside the server record — never in logs, alerts, client responses or admin status (admin status shows store configured + queue counts only). The client merges server records over its local copy and keeps labelled demo tags as the local fallback.

**Upstash (configured 21 Dec 2026):** one shared Free Upstash Redis database (`pi-apps-shared`, $0, no card) is connected via Vercel Marketplace to all three Pi app projects, Production + Preview; app+network-namespaced keys separate HumanMissions/GlobalVoice/FoundIt and Mainnet/Testnet. Env names are `KV_REST_API_URL` + `KV_REST_API_TOKEN` (aliases `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` also accepted). Free limits shared across all apps/environments: 500K commands/month, 250 MB, 10 GB bandwidth/month — rate limits, bounded listings and caching keep usage inside that; if the store is unreachable the app falls back gracefully (logs-only fallback) and never claims records were stored.
## Manual payout from the receiving (WRP) wallet + voluntary payout address

While Pi outgoing (A2U) wallet approval is blocked, finder rewards and refunds can be paid **manually by the operator from the receiving (WRP) wallet** in Pi Wallet, then marked paid so automatic retries can never double-pay. No code in this repo makes that payment; it only records it.

- **Voluntary public address:** a finder (on the found report) or refund recipient (profile "Manual payout address" field, or with the refund request) may optionally give their **public** Pi address (starts with `G`, 56 chars, checksum-validated server-side). It is tied to the Pi-verified uid (`/me`), stored only in private server records, and **never** shown publicly, to the item owner, in logs, or in admin alerts — the owner still sees only coarse city + message. We never ask for a seed phrase/passphrase; seed-shaped (`S...`) or malformed values are rejected and not stored. `POST /api/payout-address` (Pi-authenticated; served by the refunds function via a `vercel.json` rewrite to stay within Vercel Hobby's 12-function cap) sets/clears it and refreshes the recipient's pending queue records; the response is masked only.
- **Manual-pay queue (admin only):** `GET /api/admin/manual-payments` with header `x-admin-secret: <ADMIN_SECRET value>` lists pending/blocked queue records with `idempotencyKey`, `kind`, `amount`, `itemId`/`tagCode`, `paymentId` and the recipient's voluntary `payoutAddress` (the only place the address leaves the server; no uid is returned). `?status=manual_sent` lists already-manually-paid records.
- **Marking paid:** after paying the exact queued amount manually from the receiving (WRP) wallet, `POST /api/admin/manual-payments` with the same admin secret and JSON `{"idempotencyKey":"reward-FI-ABC234","txid":"<64-hex tx hash>","amount":3}` moves the record `pending|blocked -> manual_sent` under the same distributed payout lock as automatic payouts, records txid + time, and emits the allowlisted `manual_payout_sent` admin alert (no address/uid/txid). Exact amount only; `sent`/`manual_sent` are terminal — re-marking with the same txid is idempotent, a different txid is refused. Automatic handover/refund/admin-payout retries then report paid-manual (`reward_paid_manual` / `refund_paid_manual`, recipient sees their txid) and never execute again. Requires the Upstash store (Production = Mainnet DB, Preview = separate Testnet DB); without it marking fails closed with `store_not_configured`.
- **Orphan-key caution:** the canonical reward key is `reward-<tagCode>` (one reward per tag) and refunds key on `refund-<paymentId>`. Older or ad-hoc admin-payout keys for the same item may also sit in the queue as orphans — marking one key does **not** lock a different key for the same item. Before paying, check the manual-pay list for `duplicateItemWarning` / multiple live records for the same kind+item, pay only once, mark the canonical key, and reconcile any orphan key before any automatic retry. Never pay a second key for an item already `manual_sent`/`sent`.
