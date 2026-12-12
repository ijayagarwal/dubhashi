# Dubhashi: one-page write-up

**Track:** Usage-Based · **Problem:** Interpreters for Indian languages, billed by the minute (#17) · **Built with:** Stripe Billing, OpenAI

## The problem
A nurse in Leicester has a Punjabi-speaking patient in A&E. A court in Toronto needs Tamil now. Phone-interpreting agencies charge **$1–4 per minute**. South Asian languages often need booking ahead, so staff fall back on family members, including children. The UK's NHS spent **£66m on translation and interpreting in 2019/20**, and spend is rising about 6% a year. One mid-sized trust (Doncaster & Bassetlaw) spent **£236k on spoken interpreting in 2024/25** alone.

## The product
Dubhashi is an interpreter on tap for Indian languages.
1. **Instant AI interpreter.** Staff pick a language and the AI joins immediately. It works consecutively, the way medical interpreting already works: speech → faithful first-person translation → speech, plus a **back-translation** the clinician can check.
2. **AI triage.** Every utterance is risk-scored. Consent, doses, diagnosis, allergies, pregnancy, safeguarding and legal statements trigger a **certified human interpreter in India** (auto or one tap). A rule layer backs up the model, so a dose or a consent request is never missed.
3. **Human in <60s, AI-assisted.** The interpreter sees the transcript so far and **approves or corrects each AI draft** before it is spoken. Interpreters cover more calls this way, and every high-stakes line is human-certified.
4. **Billed by the minute.** AI, human and after-hours minutes go to separate Stripe meters. Every call is itemised on the monthly invoice.

## Who pays, and how much
- **Customer:** UK NHS acute trusts and GP federations in cities with large South Asian populations (Leicester, Birmingham, Bradford, East London); UK councils; US county courts and community health centres; Canadian health authorities (Brampton, Surrey BC).
- **Price:** AI $0.25/min · certified human $0.95/min (→ $0.75 after 1,000 min/month) · after-hours $1.45/min. Calls where nobody speaks are free. That's about half the price of a traditional agency.
- **Example:** a trust using 6,000 AI + 4,000 human minutes a month pays **~$4,700/month (~$56k/yr)**, well below a typical trust's six-figure annual interpreting spend.
- **Unit economics:** a certified interpreter in India costs about $0.20–0.30 per connected minute, AI costs a few cents per minute, and after-hours in the UK/US is daytime in India. Gross margin is above 60%.

## How Stripe is used (8+ products working together)
**Checkout** (subscription mode, tax-ID collection) saves the card → **subscription with 3 metered prices** on **3 Billing Meters** → one price uses **graduated tiers** → a **billing credit grant** gives pilot credit → **invoice preview** shows the running bill → **meter event adjustments** void a disputed call before invoicing → **credit notes** refund a disputed call after invoicing → **webhooks**: `invoice.created` writes every call onto the draft invoice (zero-amount line items + custom fields + statement link); `invoice.paid`/`invoice.payment_failed` flip account state live (a failed payment pauses human escalation but keeps AI on for patient safety) → **Customer Portal** fixes the card and retries → **test clocks** close the month during the demo.

**Rules check:** customers are outside India; no escrow and no marketplace payouts (interpreters are employees paid via payroll); card payments only; demoed end to end in a Stripe sandbox.

## Why us
The founder already ships voice AI in Hindi at CallAgent (callagent.dev) and has built cross-border commerce products (ganges.world, haatglobal.com). PSTN dial-in for wards without laptops runs on that same voice stack.

## What's next
Pilot with 2 NHS trusts via the Clinical Entrepreneur network; NRPSI/ISO 17100 certified interpreter pool; GBP/CAD prices; NHS framework commits via Stripe Quotes.
