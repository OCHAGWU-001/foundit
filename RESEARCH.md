# Research — FoundIt for Pi (codename PiLost)
Date: 20 Dec 2026. Built by **Isaac Ochagwu Ijachi** (@9JA360) for Pi Next Hackathon (max 3 apps; this is app #3). Deadline 5 Jan 2027 23:59 PST.

## Pi community values (shared with HumanMissions research, ~/workspace/hackathons/pihuman/RESEARCH.md)
- Inclusive, utility-driven, mobile-first, fully KYC'd Mainnet, 60M+ engaged Pioneers in 200+ countries, local commerce, real Pi transactions for real services. Sources: https://minepi.com/blog/pi2day2025/ ; https://minepi.com/blog/pi-day-2026/ ; https://minepi.com/blog/100-days-open-network/
- Past winners: Polls for Pi (one simple job), Coinskro (escrow/disputes), Piketplace (clean multilingual UI), Blind_Lounge 2025 (privacy, KYC-only), Starmax (QR, everyday Pi spend). Judges: utility, UX, Pi integration, Pioneer growth, real Pi transactions, data privacy.
- Community pain: scams/passphrase theft #1, "no utility" skepticism → trust-first UI, honest DEMO labelling, never ask passphrase/OTP, working payment loop.
- Rules: name must not start with "Pi" → **FoundIt for Pi** (PiLost = codename only), no Pi logo, domain must not start with pi, Pi auth only, Pi-only transactions, limit data collection. https://developers.minepi.com/docs/build-first-app/MainnetListing ; https://minepi.com/blog/pi-trademark-usage/
- Payments: Pi SDK init/authenticate ['username','payments'], U2A createPayment + server approve/complete, A2U Platform API, server key env-only. https://developers.minepi.com/docs/accept-payment/Payments

## Lost-and-found safety/privacy research (20 Dec 2026)
- Privacy-protective tags relay contact without revealing name/phone/email/address; finder sees only a neutral message page; owner decides whether/how to respond; minimise data, no ongoing location tracking. https://dataremovalacademy.com/compare-lost-and-found-tag-service-protects-identity/
- Never put home address on a key tag (keys + address = security risk); anything in a QR can be read by anyone who scans — treat it as printed in large letters; use minimum contact detail; dynamic codes let destination change without reprinting. https://www.qrcodebarn.com/blog/qr-codes-for-lost-property-tags.html
- A QR tag is passive — no GPS/Bluetooth/battery; relay design beats reveal design; a legitimate contact page never asks finder for money, passwords or app install; beware fake QR stickers covering real codes (FTC parking-meter trick). https://qrdock.app/articles/qr-code-luggage-tag-privacy-lost-bag
- Separate finder page from owner record; QR is a public front door anyone can open; neutral item reference only (no account number, full name, address, child's details); scan ≠ proof of possession; owner controls pause/replace. https://urlik.app/blog/lost-item-qr-tags-private-owner-contact
- Reward/extortion: demanding ransom to return lost property can be extortion/misappropriation in law; finder may claim reasonable necessary expenses, not arbitrary charges. https://www.barelaw.in/cab-driver-demands-money-lost-phone-extortion-bns/
- Official lost-property systems pay a finder's reward (e.g. Finland: 10% of value, min €4; Dubai: up to 10% capped) and require handing items to police/lost-property office — reward-for-return is a recognised, legitimate norm when fixed in advance, not negotiated under duress. https://poliisi.fi/en/lost-property ; https://www.mediaoffice.ae/en/news/2025/november/25-11/mohammed-bin-rashid-abandoned-property
- SITA: ~24M bags mishandled in 2025 — travel loss is a huge global problem (via QRDock above).

## Product/design decisions derived
1. One core job: "Scan → private contact → safe handover → Pi reward." No feature sprawl (Polls-for-Pi lesson).
2. Privacy by design: QR encodes only an opaque tag code + URL. No name, phone, email, address, GPS. Finder page shows neutral item type + message box only. Coarse city only, typed by finder — never precise location, never tracking.
3. Anti-extortion: reward is fixed by owner in advance and escrow-funded in Pi before tag activates; finder cannot raise price; messages screened for ransom/threat terms; "report extortion" path; handover at public place / police / lost-property office encouraged; reward releases only on owner-confirmed handover code.
4. Anti-scam: never ask passphrase/OTP/payment from finder; anti-fake-sticker warning; manual code entry fallback if QR damaged; tag pause/revoke anytime.
5. Pi in core loop: owner funds reward (U2A), finder paid on confirmed return (A2U), 5% fee. KYC-verified identities on both sides = trust moat no paper tag has.
6. Low-end Android, slow network: vanilla JS, system fonts, big tap targets, works as plain web page for finder (no Pi account needed to send first message; Pi account needed to claim reward).
7. Physical-world virality: every printed tag advertises the app; bags/keys/pets/passport holders travel through airports, taxis, schools worldwide.
