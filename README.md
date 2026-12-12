# Dubhashi (दुभाषिया): Indian-language interpreters on tap, billed by the minute

**Make it Count · Stripe × The Product Folks · Track 1: Usage-Based (problem #17, "Interpreters for Indian languages, billed by the minute")**

Hospitals, councils and courts in the UK, US and Canada struggle to find Tamil, Punjabi, Bengali or Gujarati interpreters at short notice. Dubhashi puts an **AI interpreter on the line instantly**. When the AI detects a high-stakes moment (consent, medication dose, diagnosis, safeguarding, legal rights), it **brings in a certified human interpreter in India within 60 seconds**. That interpreter approves or corrects every AI draft before it is spoken.

The customer pays **per minute connected**, metered in Stripe: AI $0.25/min · human $0.95/min (graduated to $0.75 after 1,000 min) · after-hours human $1.45/min.

---

## Stripe products working together

| Stripe feature | Where it's used |
|---|---|
| **Checkout (subscription mode)** | Org onboarding saves the card and creates a subscription with 3 metered prices. Tax ID collection for public-sector VAT. |
| **Billing Meters + meter events** | `dubhashi_ai_minutes`, `dubhashi_human_minutes`, `dubhashi_afterhours_minutes`. Sent when each call ends (per started minute, idempotent identifiers). |
| **Graduated tiered pricing** | Human minutes: $0.95 for the first 1,000/month, then $0.75. |
| **Multiple usage-based prices** | The after-hours rate is decided by the *customer's* timezone at the moment the human joins. |
| **Billing credit grants** | $10 promotional pilot credit applied to metered usage. |
| **Invoice preview** (`invoices/create_preview`) | Live "what will this month cost" panel. |
| **Meter event adjustments** | Dispute an un-invoiced call → its meter events are cancelled, so it's never billed. |
| **Credit notes** | Dispute an already-invoiced call → credit note for the call, credited to the balance and used on the next invoice. |
| **Webhooks** | `invoice.created` writes every call onto the draft invoice as its own $0 line, plus custom fields and a statement link. `invoice.paid` / `invoice.payment_failed` drive account state (failed payment → human escalation paused, AI stays on). `checkout.session.completed` activates the org. `test_helpers.test_clock.ready` drives the month-end demo. |
| **Customer Portal** | Card updates and invoice history. Updating the card retries open invoices. |
| **Test clocks** | "Close billing period" advances time: draft invoice → webhook itemises the calls → finalize → saved test card charged. |

No escrow and no payouts: interpreters are employed by Dubhashi and paid via payroll in India.

---

## Run it (5 minutes)

Requires **Node 18+**. **No npm install** (zero dependencies).

```bash
cp .env.example .env            # add STRIPE_SECRET_KEY (sk_test_…) and OPENAI_API_KEY
npm run setup                   # creates product, 3 meters, 3 prices, portal config in your Stripe sandbox
stripe listen --forward-to localhost:4242/webhook   # copy the whsec_… into .env as STRIPE_WEBHOOK_SECRET
npm start                       # http://localhost:4242
```

- `/` landing page · `/app` hospital console · `/interpreter` interpreter console (open in a 2nd window)
- Test card: `4242 4242 4242 4242`, any future date, any CVC.
- `DEMO_MINUTE_SECONDS=10` makes 10 real seconds = 1 billed minute, so a live demo shows real usage.
- No OpenAI key? The app runs in **demo mode**: typed sentences, labelled demo translations, and rule-based risk detection still works.
- Each demo org gets its own Stripe **test clock**. To show a second full billing cycle, click **New org**.

### Offline test (no network)
```bash
node scripts/mock-stripe.js &   # mock Stripe on :12111
STRIPE_API_BASE=http://localhost:12111 STRIPE_SECRET_KEY=sk_test_mock STRIPE_WEBHOOK_SECRET=whsec_test npm run setup
STRIPE_API_BASE=http://localhost:12111 STRIPE_SECRET_KEY=sk_test_mock STRIPE_WEBHOOK_SECRET=whsec_test npm start
```

## Architecture

```
Browser (staff)  ── mic/typed turn ──▶  server.js ──▶ OpenAI: transcribe → translate+risk triage (JSON) → TTS
      ▲   SSE                               │
      └──────── live turns, feed ───────────┤──▶ Stripe: Checkout · meter events · credit grants · previews
Browser (interpreter, India) ◀── SSE ───────┤      · adjustments · credit notes · portal · test clocks
                                            ◀── Stripe webhooks (signed, verified with HMAC-SHA256)
```

- `server.js`: HTTP API, SSE, webhook handler, Stripe flows
- `lib/ai.js`: interpreting pipeline (STT → faithful translation + back-translation + risk triage → TTS) with model fallbacks
- `lib/stripe.js`: dependency-free Stripe REST client and webhook signature verification
- `lib/pricing.js`: one source of truth for rates and tiers
- `scripts/setup-stripe.js`: idempotent sandbox setup · `scripts/mock-stripe.js`: offline mock for testing

## Roadmap
- PSTN dial-in for wards without laptops (built on the founder's CallAgent voice stack)
- Per-currency prices (GBP/CAD) via `currency_options`; annual commits via Quotes for NHS framework contracts
- Interpreter certification records, ISO 17100/NRPSI mapping, HIPAA/DSPT compliance
