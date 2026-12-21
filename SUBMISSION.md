# Submission draft — FoundIt for Pi
Builder: **Isaac Ochagwu Ijachi** (@9JA360), Nigeria, solo. Pi Next Hackathon, deadline 5 Jan 2027 23:59 PST.

- **App name:** FoundIt for Pi (codename PiLost; trademark-safe)
- **Category:** Utility / commerce-adjacent (everyday Pi spend + earn)
- **One-liner:** QR tags that bring lost things home — private contact, safe handover, Pi reward.
- **Description:** Owners create QR tags for bags, keys, pets and passport holders and fund a Pi reward in advance. A finder anywhere on Earth scans (or types the code), messages the owner privately — no personal data is ever shown, coarse city only — arranges a safe public handover, and is paid in Pi on owner confirmation. Ransom demands are blocked by design: the reward is fixed before the tag activates.
- **Why Pioneers / why now:** 60M+ KYC-verified Pioneers in 200+ countries are a living lost-and-found network no startup can copy. ~24M bags mishandled yearly (SITA). Every printed tag markets Pi in the physical world.
- **Pi integration:** Pi authentication (username+payments), U2A reward funding via createPayment with server approve/complete, A2U finder payout via Platform API, Pi-only, demo mode labelled outside Pi Browser.
- **Safety:** relay-never-reveal, anti-extortion screening + report path, public-place handover, pause/revoke, fake-sticker warning, never asks passphrase/OTP.
- **Repository:** https://github.com/OCHAGWU-001/foundit
- **Live app:** https://foundit-eight-lake.vercel.app (deployed 20 Dec 2026, Vercel Hobby; demo mode labelled outside Pi Browser)

## Demo video script (≤3 min)
1. (0:00) Hook: bag left in taxi. "My name and number are NOT on this tag — watch it come home."
2. (0:20) Create tag, fund 3 Pi reward in Pi Browser, print QR, attach to bag.
3. (0:50) Finder scans QR in another city → private message form, city only → owner notified, no personal data either way.
4. (1:30) Ransom attempt demo: message blocked. "Reward was fixed before the tag went live."
5. (1:50) Safe handover at staff desk → owner confirms → finder paid in Pi on screen.
6. (2:30) Close: "60 million Pioneers. Every tag a billboard. Lost it? A Pioneer finds it. FoundIt for Pi — by Isaac Ochagwu Ijachi."

## Checklist before submit
- [x] GitHub repo public, README renders — https://github.com/OCHAGWU-001/foundit
- [x] Deploy live https://foundit-eight-lake.vercel.app (subdomain not starting with pi) — mobile/real screenshots to recapture
- [ ] Developer Portal app + validation-key.txt, PI_API_KEY/ADMIN_SECRET in hosting env
- [ ] Sandbox U2A payment test, then small real Mainnet payment
- [ ] Mainnet listing application
- [ ] Demo video recorded/uploaded
- [ ] Enter app on Hackathon page before 5 Jan 2027 23:59 PST

## Pi Sign-In (web)

Pi Sign-In is enabled in the Pi Developer Console (Production/Mainnet). The web app offers **Sign in with Pi (web)** using the official OAuth implicit flow with username scope only, CSRF state verification, and identity verification via `GET https://api.minepi.com/v2/me`. Registered redirect URI: `https://foundit-eight-lake.vercel.app/signin/callback.html`. Pi Browser SDK authentication (`username` + `payments`) and Pi payments remain available inside Pi Browser; the web sign-in flow is identity-only and never asks for a passphrase.

## Admin alerts + status (refund/payout monitoring)

Every verified refund request and payout outcome emits one structured server log line in Vercel Logs — search `PI_ADMIN_ALERT` (events `refund_requested`, `refund_pending`, `refund_sent`, `payout_pending`, `payout_sent`). Each line is JSON with only `app`, `amount`, `paymentId`, `code`, `network`, `kind`, `timestamp` — never uid, wallet addresses, seeds, API keys or tokens. In Vercel: project `foundit` → Logs → search `PI_ADMIN_ALERT` (Production = Mainnet, Preview/sandbox deployment = Testnet); filter further with e.g. `refund_pending`.

Optional push alerts: set env `ADMIN_ALERT_WEBHOOK_URL` (Production and Preview separately in Vercel env settings, never committed) to an HTTPS webhook Isaac controls (chat/automation endpoint). The same JSON is POSTed with a 3s timeout; a webhook failure never blocks or changes a refund/payout. Unset = logs only.

Live status snapshot: `GET https://foundit-eight-lake.vercel.app/api/admin/status` (Mainnet) or `GET https://foundit-sandbox.vercel.app/api/admin/status` (Testnet), header `x-admin-secret: <ADMIN_SECRET value>` (value stays in Vercel env / Isaac's hands, never in chat or repo). Returns network, outgoing wallet configured/seed-valid/masked address/balance when Horizon answers, incomplete App-to-User payments count/total/ids/amounts/status, and whether the alert webhook is configured. No secrets, uids or full addresses are returned; without the secret it returns 403.


## Cross-device records + payout queue

Server records (Upstash Redis REST store (configured, shared free DB), `api/_store.js`) make tags findable cross-device: authenticated `GET/POST /api/tags` (funding `paymentId` verified server-side), authenticated `POST /api/found-reports` capturing the finder's Pi uid privately (owner sees coarse city + message only), owner-verified `POST /api/handover/confirm` paying the captured finder through an idempotent refund/payout queue (status/attempts/blocker code; `pending_blocked` until the outgoing wallet is approved/funded), and `GET /api/payments/refunds` for own-refund merge. Uids never appear in logs, alerts, client or admin output; admin status reports store configured + queue counts.

**Upstash (configured 21 Dec 2026):** one shared Free Upstash Redis database (`pi-apps-shared`, $0, no card) is connected via Vercel Marketplace to all three Pi app projects, Production + Preview; app+network-namespaced keys separate HumanMissions/GlobalVoice/FoundIt and Mainnet/Testnet. Env names are `KV_REST_API_URL` + `KV_REST_API_TOKEN` (aliases `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` also accepted). Free limits shared across all apps/environments: 500K commands/month, 250 MB, 10 GB bandwidth/month — rate limits, bounded listings and caching keep usage inside that; if the store is unreachable the app falls back gracefully (logs-only fallback) and never claims records were stored.
## Manual payout fallback (receiving/WRP wallet)

While Pi outgoing (A2U) approval is pending, rewards/refunds can be paid manually by the operator from the receiving (WRP) wallet and marked `manual_sent` via the ADMIN_SECRET-only `GET/POST /api/admin/manual-payments` queue (exact amount + 64-hex txid, same distributed payout lock, terminal against automatic retries, allowlisted `manual_payout_sent` alert). Recipients may voluntarily supply a public Pi address (starts with `G`, checksum-validated, tied to the Pi-verified uid, private/admin-only — never public, never shown to the item owner, never in logs/alerts; we never ask for a seed phrase/passphrase and seed-shaped values are rejected). User status shows paid-manual (`reward_paid_manual`/`refund_paid_manual`) with the recipient's txid. Orphan-key caution: canonical keys are `reward-<tagCode>` / `refund-<paymentId>`; check the queue for duplicate live records for the same item before paying, since marking one key does not lock a different orphan key.
