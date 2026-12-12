# 3-minute demo script (rehearse twice)

**Before you go on stage:** server running, `stripe listen` running, `DEMO_MINUTE_SECONDS=10`. Open 3 windows:
(1) `/app` with a **fresh org already through Checkout**, (2) `/interpreter` side by side, (3) the Stripe Dashboard → Billing → Meters / Invoices.
Have a backup org that already has an invoice, in case Wi-Fi is slow.

---

**0:00 Hook (15s)**
"A nurse in Leicester has a Punjabi-speaking patient. The interpreter agency says: 2 hours, and $3 a minute. Dubhashi gets her an interpreter in **zero seconds**, and a certified one in under 60."

**0:15 Onboarding (20s)**: show Stripe Checkout (or point at the org you already created)
"The trust saves a card once with Stripe Checkout. It's a subscription with **three metered prices on three Billing Meters**: AI minutes, human minutes, after-hours minutes. Stripe also gave a **$10 pilot credit grant**." → point at the live events feed.

**0:35 Live call, AI (45s)**
Start a call: Punjabi, A&E. Speak or type:
- Staff: *"Hello, I'm the nurse. What is your name?"* → Punjabi audio plays. Point at the **back-translation**.
- Client (type): *"Mera naam Gurpreet hai, mainu chhaati vich dard hai"* → English appears.
- Staff: *"We need your consent for surgery, and you will get 5 mg of morphine."*
→ the **red ⚠ banner** appears: Consent, Procedure, Medication dose → auto-request for a human.
"The AI knows when it should not be the one interpreting."

**1:20 Human joins (30s)**: switch to the interpreter window
A ding, then **Accept**. "Harpreet in Amritsar sees everything said so far." The next sentence arrives as an **AI draft** → edit one word → **Approve & speak**. Back in the console: ✓ certified · edited.
"After-hours in the UK is daytime in India, so we can staff 24/7."

**1:50 Billing (50s)**
- **End call & bill** → feed: `📈 Meter event → dubhashi_human_minutes +N`.
- Click **Seed a month of traffic** → **Refresh** the Stripe preview: three lines, graduated tier, credit applied.
- **Dispute** the call: "Dropped audio" → `meter event cancelled — never billed`.
- **Close billing period**: the test clock advances → `invoice.created` → **our webhook writes every call onto the Stripe invoice** → finalizes → `💳 invoice PAID $xxx charged`. Open the Stripe invoice and show the per-call lines.
- (If there's time) **Simulate declined card** → close again on a new org → `payment_failed` → banner: human interpreters paused, AI stays on → Portal.

**2:40 Close (20s)**
"Customer: NHS trusts, US courts and Canadian health authorities. One mid-sized NHS trust spends about £236k a year on spoken interpreting. Dubhashi is about half the price of an agency, with margins above 60%. I already run voice AI in Hindi at CallAgent, so the phone line is next. Dubhashi: make every minute count."

---

### Q&A prep
- **"Is AI safe for medical interpreting?"** AI handles routine logistics only. A rule layer plus the model flag high-stakes content, and a certified human approves every line once they've joined. Staff can request a human at any time. A back-translation is shown on every turn.
- **"Marketplace / payouts?"** No. Interpreters are employees paid via payroll in India. No Connect, no escrow.
- **"Why per minute?"** That's how the industry already buys (phone interpreting is billed per minute, rounded up). We just make it transparent and itemised.
- **"Why meters, not invoice items?"** Meters are the source of truth for usage, with tiers and credits. The webhook adds per-call lines for auditability.
- **"Data protection?"** UK GDPR/DSPT and HIPAA roadmap; audio isn't stored, only transcripts with the summary.
