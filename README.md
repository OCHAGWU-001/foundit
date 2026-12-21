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
Landing, create tag + client-side QR generation + print view, scan deep-link (`?tag=FI-XXXXXX`) + manual code fallback, finder private-message flow with ransom screening, my tags (pause/revoke/handover/confirm-return), Pi SDK auth + U2A reward funding + server approve/complete + cross-device tags/found reports (optional Upstash store) + queued automatic refund/finder-reward A2U payout, labelled demo mode outside Pi Browser, privacy/terms, safety guidance. Vanilla JS, mobile-first, low-end Android friendly.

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

**Exact Upstash setup (later, Isaac — not configured yet):** create **two separate** Upstash Redis databases, e.g. `foundit-mainnet-prod` and `foundit-testnet-preview`. In each database open the **REST API** section and copy `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (the Vercel Marketplace aliases `KV_REST_API_URL` + `KV_REST_API_TOKEN` are also accepted) (the REST pair — not the `redis://` URL and not the read-only token). In Vercel project `foundit` → Settings → Environment Variables: add the **Production** database pair scoped to **Production only**, and the separate **Preview** (Testnet) database pair scoped to **Preview only** — never point both scopes at one database, never commit or share the values. Then redeploy Production (main) and the Preview/staging deployment so both pick up their env. Verify with `GET /api/admin/status` + `x-admin-secret`: `store.configured: true`, `store.mode: "redis"`, queue counts present. Until this is set, the app runs in graceful **logs-only** fallback: alerts still land in Vercel Logs, refunds/payouts still attempt, but tags/reports/queue are not durable cross-device and responses honestly say `stored: false`.
