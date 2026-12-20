# FoundIt for Pi ◎
**Lost it? A Pioneer finds it.** Global QR lost-and-found: owners tag bags, keys, pets and passport holders; a finder anywhere scans, messages the owner **privately** (no name/phone/address/GPS ever), hands over safely in public, and earns a Pi reward fixed in advance.

Built by **Isaac Ochagwu Ijachi** (@9JA360) — Pi Next Hackathon entry #3 of 3 (deadline 5 Jan 2027 23:59 PST). Codename: PiLost. Public name follows Pi trademark guidance (must not start with "Pi").

- **Repository:** https://github.com/OCHAGWU-001/foundit
- **Live app:** https://foundit-eight-lake.vercel.app (deployed 20 Dec 2026, Vercel Hobby; demo mode labelled outside Pi Browser)

## Why it wins
- **Physical virality:** every printed tag in every airport/taxi/school advertises the app.
- **Privacy moat:** relay, never reveal — QR holds only an opaque code; coarse city only.
- **Anti-extortion by design:** reward escrow-funded in Pi before tag activates; finder cannot raise price; ransom messages blocked; release only on owner-confirmed handover.
- **KYC trust:** both sides are verified Pioneers — no paper tag can do this.
- Research: [RESEARCH.md](RESEARCH.md) · Pitch/demo: [SUBMISSION.md](SUBMISSION.md)

## Features
Landing, create tag + client-side QR generation + print view, scan deep-link (`?tag=FI-XXXXXX`) + manual code fallback, finder private-message flow with ransom screening, my tags (pause/revoke/handover/confirm-return), Pi SDK auth + U2A escrow funding + server approve/complete + guarded A2U payout, labelled demo mode outside Pi Browser, privacy/terms, safety guidance. Vanilla JS, mobile-first, low-end Android friendly.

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
