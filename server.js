// Dubhashi — Indian-language interpreters on tap, billed by the minute.
// Zero-dependency Node 18+ server: static files, JSON API, SSE, Stripe webhooks.
require('./lib/env').loadEnv();
const http = require('http');
const fs = require('fs');
const path = require('path');
const { stripe, verifyWebhook } = require('./lib/stripe');
const { state, save, id } = require('./lib/db');
const { PRICING, estimateCents, fmt } = require('./lib/pricing');
const ai = require('./lib/ai');

const PORT = Number(process.env.PORT || 4242);
const APP_URL = (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const DEMO_MINUTE_SECONDS = Number(process.env.DEMO_MINUTE_SECONDS || 60); // set 10 for a fast demo: 10 real seconds = 1 billed minute
const USE_TEST_CLOCK = process.env.USE_TEST_CLOCK !== 'false';
const PILOT_CREDIT_CENTS = Number(process.env.PILOT_CREDIT_CENTS || 1000);
const ONBOARDING_FEE_CENTS = Number(process.env.ONBOARDING_FEE_CENTS || 0); // optional one-time fee charged at Checkout
const CFG_FILE = path.join(__dirname, 'data', 'stripe-config.json');

function stripeCfg() {
  try { return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch { return null; }
}
const stripeReady = () => !!(process.env.STRIPE_SECRET_KEY && stripeCfg());

// ---------- SSE ----------
const orgStreams = new Map(); // orgId -> Set(res)
const interpStreams = new Set();
function sseSend(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
function pushOrg(orgId, event, data) { for (const r of orgStreams.get(orgId) || []) sseSend(r, event, data); }
function pushInterp(event, data) { for (const r of interpStreams) sseSend(r, event, data); }
setInterval(() => { for (const s of orgStreams.values()) for (const r of s) r.write(': ping\n\n'); for (const r of interpStreams) r.write(': ping\n\n'); }, 20000);

function feed(orgId, text, level = 'info', source = 'app') {
  if (!orgId) return;
  const item = { at: Date.now(), text, level, source };
  (state.feed[orgId] = state.feed[orgId] || []).unshift(item);
  state.feed[orgId] = state.feed[orgId].slice(0, 80);
  save();
  pushOrg(orgId, 'feed', item);
  console.log(`[${orgId}] ${source}: ${text}`);
}

// ---------- helpers ----------
const now = () => Date.now();
const sec = ms => Math.floor(ms / 1000);
function orgByCustomer(cus) { return Object.values(state.orgs).find(o => o.stripeCustomerId === cus); }
function callsOf(orgId) { return Object.values(state.calls).filter(c => c.orgId === orgId).sort((a, b) => b.startedAt - a.startedAt); }
function invSubId(inv) { return inv.subscription || inv.parent?.subscription_details?.subscription || null; }

function isAfterHours(ts, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'Europe/London', hour: 'numeric', hour12: false, weekday: 'short' }).formatToParts(new Date(ts));
    const hour = Number(parts.find(p => p.type === 'hour').value);
    const wd = parts.find(p => p.type === 'weekday').value;
    return wd === 'Sat' || wd === 'Sun' || hour < 8 || hour >= 20;
  } catch { return false; }
}

function periodUsage(orgId) {
  const u = { ai: 0, human: 0, after: 0, calls: 0 };
  for (const c of callsOf(orgId)) {
    if (c.status !== 'ended' || c.invoiceId) continue;
    u.ai += c.minutes?.ai || 0; u.human += c.minutes?.human || 0; u.after += c.minutes?.after || 0; u.calls++;
  }
  return { ...u, estimate: estimateCents(u) };
}

function orgView(org) {
  return {
    org,
    calls: callsOf(org.id).slice(0, 60),
    invoices: Object.values(state.invoices).filter(i => i.orgId === org.id).sort((a, b) => b.created - a.created),
    feed: (state.feed[org.id] || []).slice(0, 50),
    usage: periodUsage(org.id),
  };
}

// ---------- Stripe flows ----------
async function createOrg({ name, email, country, timezone, sector }) {
  const cfg = stripeCfg();
  if (!cfg || !process.env.STRIPE_SECRET_KEY) throw httpErr(400, 'Stripe is not configured. Run: npm run setup');
  const org = {
    id: id('org'), name: name || 'Riverside Community Hospital', email: email || 'interpreting@example.org',
    country: country || 'GB', timezone: timezone || 'Europe/London', sector: sector || 'Healthcare',
    status: 'pending', createdAt: now(),
  };
  if (USE_TEST_CLOCK) {
    const clock = await stripe.post('/v1/test_helpers/test_clocks', { frozen_time: sec(now()), name: `Dubhashi · ${org.name}`.slice(0, 300) });
    org.testClockId = clock.id;
    org.clockTime = clock.frozen_time;
  }
  const cus = await stripe.post('/v1/customers', {
    name: org.name, email: org.email, test_clock: org.testClockId,
    address: { country: org.country },
    metadata: { dubhashi_org: org.id, sector: org.sector, timezone: org.timezone },
  });
  org.stripeCustomerId = cus.id;
  const session = await stripe.post('/v1/checkout/sessions', {
    mode: 'subscription',
    customer: cus.id,
    payment_method_types: ['card'],
    line_items: [
      { price: cfg.prices.ai }, { price: cfg.prices.human }, { price: cfg.prices.after },
      ...(ONBOARDING_FEE_CENTS > 0 ? [{ quantity: 1, price_data: { currency: 'usd', unit_amount: ONBOARDING_FEE_CENTS, product_data: { name: 'Onboarding: data-processing agreement, staff training, language routing' } } }] : []),
    ],
    billing_address_collection: 'required',
    customer_update: { name: 'auto', address: 'auto' },
    tax_id_collection: { enabled: true },
    subscription_data: { metadata: { dubhashi_org: org.id }, description: 'Dubhashi interpreting — billed monthly in arrears per minute connected' },
    metadata: { dubhashi_org: org.id },
    custom_text: { submit: { message: `${ONBOARDING_FEE_CENTS > 0 ? `Today: one-time onboarding ${fmt(ONBOARDING_FEE_CENTS)}. Then` : 'Nothing is charged today. Then'} you pay monthly, per minute connected: AI $0.25, certified human $0.95 (→ $0.75 after 1,000 min), after-hours $1.45.` } },
    success_url: `${APP_URL}/app?org=${org.id}&checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${APP_URL}/app?org=${org.id}&checkout=cancelled`,
  });
  org.checkoutSessionId = session.id;
  state.orgs[org.id] = org; save();
  feed(org.id, `Organisation created · Stripe customer ${cus.id}${org.testClockId ? ` on test clock ${org.testClockId}` : ''}`, 'info', 'stripe');
  feed(org.id, `Checkout session ${session.id} opened (subscription mode, 3 metered prices)`, 'info', 'stripe');
  return { org, url: session.url };
}

async function activateOrg(org, subscriptionId, source) {
  if (org.status === 'active' && org.subscriptionId) return;
  const sub = await stripe.get(`/v1/subscriptions/${subscriptionId}`);
  const cfg = stripeCfg();
  org.subscriptionId = sub.id;
  org.items = {};
  for (const it of sub.items.data) {
    const kind = Object.keys(cfg.prices).find(k => cfg.prices[k] === it.price.id);
    if (kind) org.items[kind] = it.id;
  }
  org.periodStart = sub.current_period_start || sub.items.data[0]?.current_period_start;
  org.periodEnd = sub.current_period_end || sub.items.data[0]?.current_period_end;
  org.status = 'active';
  save();
  feed(org.id, `✅ Subscription ${sub.id} active — card saved, metered billing armed (via ${source})`, 'success', source);
  if (PILOT_CREDIT_CENTS > 0 && !org.pilotCreditId) {
    try {
      const grant = await stripe.post('/v1/billing/credit_grants', {
        customer: org.stripeCustomerId, name: 'Dubhashi pilot credit', category: 'promotional',
        amount: { type: 'monetary', monetary: { currency: 'usd', value: PILOT_CREDIT_CENTS } },
        applicability_config: { scope: { price_type: 'metered' } },
        metadata: { dubhashi_org: org.id },
      });
      org.pilotCreditId = grant.id; save();
      feed(org.id, `🎁 Billing credit grant ${grant.id}: ${fmt(PILOT_CREDIT_CENTS)} pilot credit applied to metered usage`, 'success', 'stripe');
    } catch (e) { feed(org.id, `Credit grant skipped: ${e.message}`, 'warn', 'stripe'); }
  }
  pushOrg(org.id, 'org', org);
}

async function meterTimestamp(org) {
  // Usage must land inside the open service period. For test-clock customers we stamp events with the
  // clock's frozen time (+1s): valid whether Stripe checks against real time or simulated time.
  if (org.testClockId && (process.env.METER_TIMESTAMP_MODE || 'clock') === 'clock' && org.clockTime) {
    return org.clockTime + 1;
  }
  return sec(now());
}

async function sendMeter(org, kind, value, identifier) {
  const cfg = stripeCfg();
  const ev = await stripe.post('/v1/billing/meter_events', {
    event_name: cfg.meters[kind].event_name,
    identifier,
    timestamp: await meterTimestamp(org),
    payload: { stripe_customer_id: org.stripeCustomerId, value: String(value) },
  });
  return { kind, event_name: cfg.meters[kind].event_name, identifier: ev.identifier || identifier, value, at: now() };
}

async function previewInvoice(org) {
  if (!org.subscriptionId) return null;
  let inv;
  try {
    inv = await stripe.post('/v1/invoices/create_preview', { customer: org.stripeCustomerId, subscription: org.subscriptionId });
  } catch (e) {
    inv = await stripe.get('/v1/invoices/upcoming', { customer: org.stripeCustomerId, subscription: org.subscriptionId });
  }
  return {
    total: inv.total, subtotal: inv.subtotal, amount_due: inv.amount_due, currency: inv.currency,
    lines: (inv.lines?.data || []).map(l => ({ description: l.description, quantity: l.quantity, amount: l.amount })),
    credits: inv.total_pretax_credit_amounts || null,
  };
}

function cacheInvoice(inv) {
  const org = orgByCustomer(inv.customer);
  if (!org) return null;
  const prev = state.invoices[inv.id] || {};
  state.invoices[inv.id] = {
    ...prev,
    id: inv.id, orgId: org.id, number: inv.number, status: inv.status, total: inv.total, amount_paid: inv.amount_paid,
    amount_due: inv.amount_due, currency: inv.currency, hosted_invoice_url: inv.hosted_invoice_url, invoice_pdf: inv.invoice_pdf,
    billing_reason: inv.billing_reason, created: inv.created, period_start: inv.period_start, period_end: inv.period_end,
    lines: (inv.lines?.data || []).map(l => ({ description: l.description, quantity: l.quantity, amount: l.amount })),
  };
  save();
  pushOrg(org.id, 'invoice', state.invoices[inv.id]);
  return state.invoices[inv.id];
}

async function refreshInvoices(org) {
  const list = await stripe.get('/v1/invoices', { customer: org.stripeCustomerId, limit: 10 });
  list.data.forEach(cacheInvoice);
}

// Stamp an itemised call log onto a draft cycle invoice (webhook: invoice.created, or close-period fallback)
const stamping = new Set();
async function stampInvoice(inv) {
  const org = orgByCustomer(inv.customer);
  if (!org || inv.status !== 'draft' || stamping.has(inv.id) || state.invoices[inv.id]?.stamped) return;
  if (inv.billing_reason && !['subscription_cycle', 'subscription_update', 'subscription_threshold'].includes(inv.billing_reason)) return;
  stamping.add(inv.id);
  try {
    const calls = callsOf(org.id).filter(c => c.status === 'ended' && !c.invoiceId && c.billable).reverse();
    let itemised = 0;
    for (const c of calls.slice(0, 60)) {
      const d = new Date(c.startedAt).toLocaleString('en-GB', { timeZone: org.timezone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
      const parts = [];
      if (c.minutes.ai) parts.push(`AI ${c.minutes.ai} min`);
      if (c.minutes.human) parts.push(`Human ${c.minutes.human} min`);
      if (c.minutes.after) parts.push(`After-hours ${c.minutes.after} min`);
      try {
        await stripe.post('/v1/invoiceitems', {
          customer: org.stripeCustomerId, invoice: inv.id, currency: 'usd', amount: 0,
          description: `Call ${c.ref} · ${d} · ${ai.LANGS[c.language]?.name} · ${c.dept || 'General'} · ${parts.join(' + ')} (billed via meter above)`.slice(0, 500),
          metadata: { dubhashi_call: c.id },
        });
        itemised++;
      } catch (e) {
        feed(org.id, `Per-call line items not accepted (${e.message}); using statement link instead`, 'warn', 'webhook');
        break;
      }
    }
    for (const c of calls) c.invoiceId = inv.id;
    const u = calls.reduce((a, c) => ({ ai: a.ai + c.minutes.ai, human: a.human + c.minutes.human, after: a.after + c.minutes.after }), { ai: 0, human: 0, after: 0 });
    await stripe.post(`/v1/invoices/${inv.id}`, {
      description: `Dubhashi interpreting for ${org.name}. Every call is itemised below and in your statement: ${APP_URL}/statement/${inv.id}`,
      custom_fields: [
        { name: 'Calls this period', value: `${calls.length} calls · AI ${u.ai} · Human ${u.human} · After-hrs ${u.after} min`.slice(0, 140) },
        { name: 'Itemised statement', value: `${APP_URL}/statement/${inv.id}`.slice(0, 140) },
      ],
      metadata: { dubhashi_org: org.id, dubhashi_calls: String(calls.length) },
    });
    state.invoices[inv.id] = { ...(state.invoices[inv.id] || {}), id: inv.id, orgId: org.id, stamped: true, callIds: calls.map(c => c.id), created: inv.created };
    save();
    feed(org.id, `🧾 Webhook stamped draft invoice ${inv.id}: ${itemised} calls itemised + statement link`, 'success', 'webhook');
    pushOrg(org.id, 'calls', callsOf(org.id).slice(0, 60));
  } finally { stamping.delete(inv.id); }
}

// ---- Close the month with a Stripe test clock (two steps: draft -> finalize & charge) ----
async function closePeriod(org) {
  if (!org.testClockId) throw httpErr(400, 'This org is not on a test clock (USE_TEST_CLOCK=false).');
  if (org.closing && !org.closing.done) throw httpErr(409, 'Already closing the period…');
  const sub = await stripe.get(`/v1/subscriptions/${org.subscriptionId}`);
  const periodEnd = sub.current_period_end || sub.items.data[0].current_period_end;
  org.closing = { step: 1, periodEnd, startedAt: now(), handled: {} };
  save();
  feed(org.id, `⏩ Closing billing period: advancing test clock to period end (${new Date(periodEnd * 1000).toUTCString()})`, 'info', 'stripe');
  // Give Stripe a moment to aggregate the most recent meter events
  await new Promise(r => setTimeout(r, 4000));
  await stripe.post(`/v1/test_helpers/test_clocks/${org.testClockId}/advance`, { frozen_time: periodEnd + 120 });
  pollClock(org.id);
}

async function onClockReady(org) {
  const c = org.closing;
  if (!c || c.done || c.handled[c.step]) return;
  c.handled[c.step] = true; save();
  if (c.step === 1) {
    feed(org.id, 'Clock reached period end → Stripe generated the draft cycle invoice', 'info', 'stripe');
    const drafts = await stripe.get('/v1/invoices', { customer: org.stripeCustomerId, status: 'draft', limit: 10 });
    for (const inv of drafts.data) { await stampInvoice(inv); cacheInvoice(inv); }
    c.step = 2; save();
    feed(org.id, '⏩ Advancing past the 1-hour finalization grace period → invoice finalizes and the saved card is charged', 'info', 'stripe');
    await stripe.post(`/v1/test_helpers/test_clocks/${org.testClockId}/advance`, { frozen_time: c.periodEnd + 3 * 3600 });
    pollClock(org.id);
  } else {
    c.done = true;
    org.cyclesClosed = (org.cyclesClosed || 0) + 1;
    const clock = await stripe.get(`/v1/test_helpers/test_clocks/${org.testClockId}`);
    org.clockTime = clock.frozen_time;
    try {
      const sub = await stripe.get(`/v1/subscriptions/${org.subscriptionId}`);
      org.periodStart = sub.current_period_start || sub.items.data[0]?.current_period_start;
      org.periodEnd = sub.current_period_end || sub.items.data[0]?.current_period_end;
    } catch {}
    save();
    await refreshInvoices(org);
    feed(org.id, 'Billing period closed. To demo another full cycle, click "New org" (each demo org gets its own test clock).', 'success', 'stripe');
    pushOrg(org.id, 'org', org);
  }
}

const polling = new Set();
function pollClock(orgId) {
  if (polling.has(orgId)) return;
  polling.add(orgId);
  const started = now();
  const tick = async () => {
    const org = state.orgs[orgId];
    try {
      const clock = await stripe.get(`/v1/test_helpers/test_clocks/${org.testClockId}`);
      if (clock.status === 'ready' && clock.frozen_time >= (org.closing.step === 1 ? org.closing.periodEnd + 120 : org.closing.periodEnd + 3 * 3600)) {
        polling.delete(orgId);
        return onClockReady(org).catch(e => feed(orgId, `Close period error: ${e.message}`, 'error', 'stripe'));
      }
      if (clock.status === 'internal_failure') { polling.delete(orgId); return feed(orgId, 'Test clock failed to advance', 'error', 'stripe'); }
    } catch (e) { console.warn('poll', e.message); }
    if (now() - started > 120000) { polling.delete(orgId); return feed(orgId, 'Test clock is taking long; check the Stripe dashboard', 'warn', 'stripe'); }
    setTimeout(tick, 2000);
  };
  setTimeout(tick, 2000);
}

// ---------- Calls ----------
function newCall(org, { language, staffName, dept, forceAfterHours }) {
  const n = callsOf(org.id).length + 1;
  const call = {
    id: id('call'), ref: `DB-${String(n).padStart(4, '0')}`, orgId: org.id, language: language || 'pa', staffName: staffName || 'Nurse Jones', dept: dept || 'A&E',
    forceAfterHours: !!forceAfterHours, mode: 'ai', status: 'live', startedAt: now(), turns: [], minutes: { ai: 0, human: 0, after: 0 },
  };
  state.calls[call.id] = call; save();
  feed(org.id, `📞 Call ${call.ref} started · ${ai.LANGS[call.language].name} · AI interpreter connected instantly`, 'info', 'app');
  pushInterp('call', call);
  return call;
}

async function addTurn(call, { speaker, text, audio, mime }) {
  const from = speaker === 'staff' ? 'en' : call.language;
  const to = speaker === 'staff' ? call.language : 'en';
  let original = (text || '').trim();
  if (!original && audio) original = (await ai.transcribe(audio, mime, from)).trim();
  if (!original) throw httpErr(400, 'Nothing heard — try again or type the sentence.');
  const tr = await ai.translate({ text: original, from, to, history: call.turns });
  const turn = {
    id: id('t'), speaker, from, to, original, translation: tr.translation, back_translation: tr.back_translation,
    risk: tr.risk, risk_reasons: tr.risk_reasons, model: tr.model, at: now(),
    by: call.mode === 'human' ? 'human' : 'ai', status: call.mode === 'human' ? 'pending_review' : 'delivered',
  };
  call.turns.push(turn);
  const audioOut = turn.status === 'delivered' ? await ai.tts(turn.translation) : null;
  save();
  pushOrg(call.orgId, 'turn', { callId: call.id, turn: { ...turn, audio: audioOut } });
  pushInterp('turn', { callId: call.id, turn });
  if (tr.risk === 'high' && call.mode === 'ai' && call.status === 'live') {
    feed(call.orgId, `⚠️ ${call.ref}: high-stakes moment detected (${tr.risk_reasons.join(', ') || 'clinical'}) — recommend certified human interpreter`, 'warn', 'ai');
  }
  return { ...turn, audio: audioOut };
}

async function endCall(call) {
  if (call.status === 'ended' || call.status === 'voided') return call;
  const org = state.orgs[call.orgId];
  call.endedAt = now();
  const unit = DEMO_MINUTE_SECONDS * 1000;
  const humanStart = call.humanJoinedAt || null;
  const aiMs = (humanStart || call.endedAt) - call.startedAt;
  const humanMs = humanStart ? call.endedAt - humanStart : 0;
  const spoke = call.turns.length > 0;
  const after = humanStart && (call.forceAfterHours || isAfterHours(humanStart, org.timezone));
  call.minutes = {
    ai: spoke ? Math.max(1, Math.ceil(aiMs / unit)) : 0, // per started minute, like the industry
    human: spoke && humanStart && !after ? Math.max(1, Math.ceil(humanMs / unit)) : 0,
    after: spoke && humanStart && after ? Math.max(1, Math.ceil(humanMs / unit)) : 0,
  };
  call.billable = spoke;
  call.status = 'ended';
  call.amountCents = estimateCents(call.minutes).total;
  call.meterEvents = [];
  save();
  if (!spoke) {
    feed(org.id, `${call.ref} ended — nobody spoke, so it is never billed`, 'info', 'app');
  } else if (stripeReady() && org.stripeCustomerId && org.status !== 'pending') {
    for (const kind of ['ai', 'human', 'after']) {
      if (!call.minutes[kind]) continue;
      try {
        const ev = await sendMeter(org, kind, call.minutes[kind], `${call.id}_${kind}`);
        call.meterEvents.push(ev);
        feed(org.id, `📈 Meter event → ${ev.event_name} +${call.minutes[kind]} min (${call.ref})`, 'success', 'stripe');
      } catch (e) { feed(org.id, `Meter event failed: ${e.message}`, 'error', 'stripe'); }
    }
  }
  save();
  pushOrg(org.id, 'call', call);
  pushInterp('call', { ...call, turns: undefined });
  ai.summarize(call).then(s => { call.summary = s; save(); pushOrg(org.id, 'call', call); }).catch(() => {});
  return call;
}

async function disputeCall(call, reason) {
  const org = state.orgs[call.orgId];
  if (call.status !== 'ended' || !call.billable) throw httpErr(400, 'Only billed calls can be disputed');
  if (call.disputed) throw httpErr(409, 'Already disputed');
  call.disputed = { reason: reason || 'Audio quality', at: now() };
  const inv = call.invoiceId && state.invoices[call.invoiceId];
  if (!call.invoiceId) {
    // Not invoiced yet: cancel the meter events so the minutes never reach an invoice
    for (const ev of call.meterEvents || []) {
      try {
        await stripe.post('/v1/billing/meter_event_adjustments', { event_name: ev.event_name, type: 'cancel', cancel: { identifier: ev.identifier } });
        feed(org.id, `↩️ Meter event ${ev.identifier} cancelled (${call.ref}: ${call.disputed.reason}) — never billed`, 'success', 'stripe');
      } catch (e) { feed(org.id, `Meter cancel failed: ${e.message}`, 'error', 'stripe'); }
    }
    call.status = 'voided';
    call.billable = false;
  } else if (inv && ['paid', 'open'].includes(inv.status)) {
    // Already invoiced: issue a credit note; credit goes to the customer balance and is used on the next invoice
    try {
      const amount = call.amountCents;
      const params = {
        invoice: call.invoiceId, reason: 'product_unsatisfactory', memo: `${call.ref} disputed: ${call.disputed.reason}`,
        lines: [{ type: 'custom_line_item', description: `${call.ref} credited — ${call.disputed.reason}`, quantity: 1, unit_amount: amount }],
      };
      if (inv.status === 'paid') params.credit_amount = amount;
      const cn = await stripe.post('/v1/credit_notes', params);
      call.creditNoteId = cn.id; call.status = 'credited';
      feed(org.id, `💸 Credit note ${cn.number || cn.id}: ${fmt(amount)} for ${call.ref} → applied to the next invoice`, 'success', 'stripe');
    } catch (e) { feed(org.id, `Credit note failed: ${e.message}`, 'error', 'stripe'); throw httpErr(400, e.message); }
  } else {
    throw httpErr(409, 'Invoice still being finalized — try again in a moment');
  }
  save();
  pushOrg(org.id, 'call', call);
  return call;
}

// Seed a realistic month of traffic (aggregated into one meter event per meter)
async function seedMonth(org) {
  if (org.status !== 'active') throw httpErr(400, 'Activate billing first');
  const langs = ['pa', 'pa', 'gu', 'bn', 'ta', 'ur', 'pa', 'gu', 'hi', 'ml'];
  const depts = ['A&E', 'Maternity', 'Outpatients', 'Oncology', 'GP surgery', 'Pharmacy', 'Housing office', 'Family court'];
  const tot = { ai: 0, human: 0, after: 0 };
  const created = [];
  for (let i = 0; i < 28; i++) {
    const human = Math.random() < 0.45;
    const after = human && Math.random() < 0.25;
    const m = { ai: 2 + Math.floor(Math.random() * 9), human: 0, after: 0 };
    if (human) m[after ? 'after' : 'human'] = 6 + Math.floor(Math.random() * 22);
    const n = callsOf(org.id).length + 1;
    const c = {
      id: id('call'), ref: `DB-${String(n).padStart(4, '0')}`, orgId: org.id, language: langs[i % langs.length], dept: depts[Math.floor(Math.random() * depts.length)],
      staffName: 'Ward staff', mode: human ? 'human' : 'ai', status: 'ended', startedAt: now() - (28 - i) * 3600 * 1000 * 0.5, endedAt: now(), turns: [], minutes: m,
      billable: true, seeded: true, amountCents: estimateCents(m).total, interpreterName: human ? ['Harpreet K. (Amritsar)', 'Anjali S. (Ahmedabad)', 'Rafiq H. (Kolkata)', 'Meena R. (Chennai)'][i % 4] : null,
      summary: 'Simulated call (seeded month of traffic).', meterEvents: [],
    };
    state.calls[c.id] = c; created.push(c);
    tot.ai += m.ai; tot.human += m.human; tot.after += m.after;
  }
  save();
  const stamp = now();
  for (const kind of ['ai', 'human', 'after']) {
    if (!tot[kind]) continue;
    const ev = await sendMeter(org, kind, tot[kind], `seed_${org.id}_${kind}_${stamp}`);
    created.forEach(c => { if (c.minutes[kind]) c.meterEvents.push({ ...ev, value: c.minutes[kind], aggregate: true }); });
    feed(org.id, `📈 Meter event → ${ev.event_name} +${tot[kind]} min (28 simulated calls)`, 'success', 'stripe');
  }
  save();
  pushOrg(org.id, 'calls', callsOf(org.id).slice(0, 60));
  return tot;
}

async function simulateCardFailure(org) {
  const pm = await stripe.post('/v1/payment_methods/pm_card_chargeCustomerFail/attach', { customer: org.stripeCustomerId });
  await stripe.post(`/v1/customers/${org.stripeCustomerId}`, { invoice_settings: { default_payment_method: pm.id } });
  await stripe.post(`/v1/subscriptions/${org.subscriptionId}`, { default_payment_method: '' });
  feed(org.id, `🧪 Default card swapped for a test card that will decline at renewal (${pm.id})`, 'warn', 'stripe');
}

async function retryOpenInvoices(org) {
  const open = await stripe.get('/v1/invoices', { customer: org.stripeCustomerId, status: 'open', limit: 5 });
  for (const inv of open.data) {
    try { const paid = await stripe.post(`/v1/invoices/${inv.id}/pay`, {}); cacheInvoice(paid); }
    catch (e) { feed(org.id, `Retry of ${inv.id} failed: ${e.message}`, 'error', 'stripe'); }
  }
  return open.data.length;
}

// ---------- Webhooks ----------
async function handleEvent(evt) {
  if (state.processedEvents[evt.id]) return;
  state.processedEvents[evt.id] = Date.now(); save();
  const o = evt.data?.object || {};
  const orgId = o.metadata?.dubhashi_org;
  const org = (orgId && state.orgs[orgId]) || (o.customer && orgByCustomer(o.customer)) || (o.object === 'customer' && orgByCustomer(o.id)) || null;
  switch (evt.type) {
    case 'checkout.session.completed':
      if (org && o.subscription) await activateOrg(org, o.subscription, 'webhook');
      break;
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      if (org) { feed(org.id, `Subscription ${o.status}`, o.status === 'active' ? 'info' : 'warn', 'webhook'); }
      break;
    case 'invoice.created':
      if (org) { cacheInvoice(o); feed(org.id, `Webhook: invoice.created ${o.id} (${o.billing_reason}, draft ${fmt(o.total)})`, 'info', 'webhook'); await stampInvoice(o); }
      break;
    case 'invoice.finalized':
      if (org) { cacheInvoice(o); feed(org.id, `Webhook: invoice ${o.number || o.id} finalized · ${fmt(o.total)} due`, 'info', 'webhook'); }
      break;
    case 'invoice.paid':
      if (org) {
        cacheInvoice(o);
        if (o.amount_paid > 0) feed(org.id, `💳 Webhook: invoice ${o.number || o.id} PAID — ${fmt(o.amount_paid)} charged to the saved card`, 'success', 'webhook');
        else if (o.total > 0) feed(org.id, `Webhook: invoice ${o.number || o.id} settled — ${fmt(o.total)} covered by billing credits`, 'success', 'webhook');
        if (org.status === 'past_due') { org.status = 'active'; save(); feed(org.id, '✅ Account restored — human interpreters available again', 'success', 'webhook'); pushOrg(org.id, 'org', org); }
      }
      break;
    case 'invoice.payment_failed':
      if (org) {
        cacheInvoice(o);
        org.status = 'past_due'; save();
        feed(org.id, `❌ Webhook: payment failed on ${o.number || o.id} (${fmt(o.amount_due)}). Human escalation paused; AI interpreting stays on for patient safety. Update card in the portal.`, 'error', 'webhook');
        pushOrg(org.id, 'org', org);
      }
      break;
    case 'credit_note.created':
      if (org) feed(org.id, `Webhook: credit note ${o.number} created (${fmt(o.total)})`, 'info', 'webhook');
      break;
    case 'billing.credit_grant.created':
      if (org) feed(org.id, 'Webhook: billing credit grant confirmed', 'info', 'webhook');
      break;
    case 'customer.updated':
      if (org && org.status === 'past_due' && evt.data.previous_attributes?.invoice_settings) {
        feed(org.id, 'Card updated in portal → retrying open invoices', 'info', 'webhook');
        await retryOpenInvoices(org);
      }
      break;
    case 'test_helpers.test_clock.ready': {
      const co = Object.values(state.orgs).find(x => x.testClockId === o.id);
      if (co && co.closing && !co.closing.done) {
        const target = co.closing.step === 1 ? co.closing.periodEnd + 120 : co.closing.periodEnd + 3 * 3600;
        if (o.frozen_time >= target) await onClockReady(co);
      }
      break;
    }
    default:
      break;
  }
}

// ---------- HTTP plumbing ----------
function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
function send(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(data));
}
function readBody(req, limit = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > limit) { reject(httpErr(413, 'Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
function serveStatic(res, file) {
  const p = path.join(__dirname, 'public', file);
  if (!p.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return false;
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(p).pipe(res);
  return true;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function statementHtml(invId) {
  const inv = state.invoices[invId];
  if (!inv) return null;
  const org = state.orgs[inv.orgId];
  const calls = (inv.callIds || []).map(cid => state.calls[cid]).filter(Boolean);
  const rows = calls.map(c => {
    const e = estimateCents(c.minutes);
    return `<tr><td>${esc(c.ref)}</td><td>${new Date(c.startedAt).toLocaleString('en-GB', { timeZone: org.timezone })}</td><td>${esc(ai.LANGS[c.language]?.name)}</td><td>${esc(c.dept)}</td><td>${c.minutes.ai}</td><td>${c.minutes.human}</td><td>${c.minutes.after}</td><td>${esc(c.interpreterName || '—')}</td><td>${fmt(e.total)}${c.status === 'credited' ? ' <b>credited</b>' : ''}</td></tr>`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Statement ${esc(inv.number || inv.id)}</title><link rel="stylesheet" href="/styles.css"></head>
  <body class="statement"><main class="wrap"><h1>Dubhashi · Itemised call statement</h1>
  <p><b>${esc(org.name)}</b> · Invoice ${esc(inv.number || inv.id)} · ${esc(inv.status || '')} ${inv.hosted_invoice_url ? `· <a href="${esc(inv.hosted_invoice_url)}">Stripe invoice</a>` : ''}</p>
  <table class="tbl"><thead><tr><th>Call</th><th>Started (${esc(org.timezone)})</th><th>Language</th><th>Dept</th><th>AI min</th><th>Human min</th><th>After-hrs min</th><th>Interpreter</th><th>List value*</th></tr></thead><tbody>${rows || '<tr><td colspan=9>No calls</td></tr>'}</tbody></table>
  <p class="muted">*Per-call values use list rates; the invoice applies graduated volume tiers and credits across the month.</p></main></body></html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, APP_URL);
  const p = url.pathname;
  try {
    // --- Stripe webhook (raw body needed for signature) ---
    if (p === '/webhook' && req.method === 'POST') {
      const raw = (await readBody(req)).toString('utf8');
      let evt;
      try { evt = verifyWebhook(raw, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET); }
      catch (e) { console.warn('[webhook] rejected:', e.message); return send(res, 400, { error: e.message }); }
      send(res, 200, { received: true }); // ack fast, then process
      handleEvent(evt).catch(e => console.error('[webhook] handler error', evt.type, e.message));
      return;
    }

    // --- SSE ---
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      const org = url.searchParams.get('org');
      if (url.searchParams.get('role') === 'interpreter') {
        interpStreams.add(res); req.on('close', () => interpStreams.delete(res));
      } else if (org) {
        if (!orgStreams.has(org)) orgStreams.set(org, new Set());
        orgStreams.get(org).add(res); req.on('close', () => orgStreams.get(org)?.delete(res));
      }
      return;
    }

    if (p.startsWith('/api/')) {
      const raw = req.method === 'GET' ? Buffer.alloc(0) : await readBody(req);
      const ctype = req.headers['content-type'] || '';
      const body = ctype.includes('application/json') && raw.length ? JSON.parse(raw.toString('utf8')) : {};
      const seg = p.split('/').filter(Boolean); // ['api', ...]

      if (p === '/api/config' && req.method === 'GET') {
        return send(res, 200, {
          stripeReady: stripeReady(), aiReady: ai.aiReady(), useTestClock: USE_TEST_CLOCK, demoMinuteSeconds: DEMO_MINUTE_SECONDS,
          webhookVerified: !!process.env.STRIPE_WEBHOOK_SECRET, pricing: PRICING, langs: ai.LANGS, pilotCreditCents: PILOT_CREDIT_CENTS,
          demoLines: { pa: require('./lib/phrasebook').chips('pa') },
        });
      }
      if (p === '/api/orgs' && req.method === 'POST') { const r = await createOrg(body); return send(res, 200, { orgId: r.org.id, url: r.url }); }

      if (seg[1] === 'orgs' && seg[2]) {
        const org = state.orgs[seg[2]];
        if (!org) throw httpErr(404, 'Unknown organisation');
        const action = seg[3];
        if (!action && req.method === 'GET') return send(res, 200, orgView(org));
        if (action === 'sync' && req.method === 'POST') {
          // Fallback if webhooks are not forwarded: read the Checkout Session directly
          const sid = body.session_id || org.checkoutSessionId;
          if (org.status === 'pending' && sid) {
            const s = await stripe.get(`/v1/checkout/sessions/${sid}`);
            if (s.status === 'complete' && s.subscription) await activateOrg(org, s.subscription, 'redirect');
          }
          return send(res, 200, orgView(org));
        }
        if (action === 'preview' && req.method === 'GET') return send(res, 200, { preview: await previewInvoice(org), local: periodUsage(org.id) });
        if (action === 'portal' && req.method === 'POST') {
          const cfg = stripeCfg();
          const s = await stripe.post('/v1/billing_portal/sessions', { customer: org.stripeCustomerId, return_url: `${APP_URL}/app?org=${org.id}`, configuration: cfg?.portalConfiguration || undefined });
          return send(res, 200, { url: s.url });
        }
        if (action === 'seed' && req.method === 'POST') return send(res, 200, { seeded: await seedMonth(org) });
        if (action === 'close-period' && req.method === 'POST') { await closePeriod(org); return send(res, 200, { ok: true }); }
        if (action === 'fail-card' && req.method === 'POST') { await simulateCardFailure(org); return send(res, 200, { ok: true }); }
        if (action === 'retry' && req.method === 'POST') return send(res, 200, { retried: await retryOpenInvoices(org) });
        if (action === 'refresh' && req.method === 'POST') { await refreshInvoices(org); return send(res, 200, orgView(org)); }
        if (action === 'calls' && req.method === 'POST') {
          if (org.status === 'pending') throw httpErr(402, 'Finish Stripe Checkout first');
          return send(res, 200, newCall(org, body));
        }
      }

      if (seg[1] === 'calls' && seg[2]) {
        const call = state.calls[seg[2]];
        if (!call) throw httpErr(404, 'Unknown call');
        const org = state.orgs[call.orgId];
        const action = seg[3];
        if (!action && req.method === 'GET') return send(res, 200, call);
        if (action === 'turn' && req.method === 'POST') {
          if (call.status !== 'live' && call.status !== 'waiting_human') throw httpErr(400, 'Call has ended');
          const speaker = url.searchParams.get('speaker') || body.speaker || 'staff';
          const isAudio = ctype.startsWith('audio/') || ctype.startsWith('video/') || ctype === 'application/octet-stream';
          const turn = await addTurn(call, { speaker, text: body.text, audio: isAudio ? raw : null, mime: ctype });
          return send(res, 200, turn);
        }
        if (action === 'escalate' && req.method === 'POST') {
          if (org.status === 'past_due') throw httpErr(402, 'Payment failed on your last invoice — update your card in the billing portal to use human interpreters.');
          if (call.mode === 'human' || call.status === 'waiting_human') return send(res, 200, call);
          call.status = 'waiting_human'; call.humanRequestedAt = now(); call.escalationReason = body.reason || 'Requested by staff';
          save();
          feed(org.id, `🙋 ${call.ref}: certified ${ai.LANGS[call.language].name} interpreter requested (${call.escalationReason}). AI keeps interpreting until they join.`, 'info', 'app');
          pushOrg(org.id, 'call', call); pushInterp('call', { ...call });
          return send(res, 200, call);
        }
        if (action === 'accept' && req.method === 'POST') {
          if (call.status !== 'waiting_human') throw httpErr(409, 'Not waiting for an interpreter');
          call.status = 'live'; call.mode = 'human'; call.humanJoinedAt = now(); call.interpreterName = body.name || 'Interpreter';
          save();
          const wait = Math.round((call.humanJoinedAt - call.humanRequestedAt) / 1000);
          feed(org.id, `🎧 ${call.interpreterName} joined ${call.ref} in ${wait}s — human minutes start now${call.forceAfterHours || isAfterHours(call.humanJoinedAt, org.timezone) ? ' (after-hours rate)' : ''}`, 'success', 'app');
          pushOrg(org.id, 'call', call); pushInterp('call', { ...call });
          return send(res, 200, call);
        }
        if (action === 'turns' && seg[4] && seg[5] === 'approve' && req.method === 'POST') {
          const t = call.turns.find(x => x.id === seg[4]);
          if (!t) throw httpErr(404, 'Unknown turn');
          if (body.text && body.text.trim() && body.text.trim() !== t.translation) { t.edited = true; t.ai_draft = t.translation; t.translation = body.text.trim(); }
          t.status = 'delivered'; t.by = 'human'; t.approvedBy = call.interpreterName;
          const audio = await ai.tts(t.translation);
          save();
          pushOrg(call.orgId, 'turn', { callId: call.id, turn: { ...t, audio } });
          pushInterp('turn', { callId: call.id, turn: t });
          return send(res, 200, t);
        }
        if (action === 'say' && req.method === 'POST') {
          // interpreter speaks freely (e.g. clarifying question) to one side
          if (call.mode !== 'human') throw httpErr(400, 'Interpreter not on call');
          const toLang = body.to === 'client' ? call.language : 'en';
          const t = { id: id('t'), speaker: 'interpreter', from: toLang, to: toLang, original: body.text, translation: body.text, back_translation: '', risk: 'low', risk_reasons: [], at: now(), by: 'human', status: 'delivered', audience: body.to };
          const audio = await ai.tts(t.translation);
          call.turns.push(t); save();
          pushOrg(call.orgId, 'turn', { callId: call.id, turn: { ...t, audio } });
          pushInterp('turn', { callId: call.id, turn: t });
          return send(res, 200, { ok: true });
        }
        if (action === 'end' && req.method === 'POST') return send(res, 200, await endCall(call));
        if (action === 'dispute' && req.method === 'POST') return send(res, 200, await disputeCall(call, body.reason));
      }

      if (p === '/api/interpreter/queue' && req.method === 'GET') {
        const live = Object.values(state.calls).filter(c => ['live', 'waiting_human'].includes(c.status)).sort((a, b) => b.startedAt - a.startedAt)
          .map(c => ({ ...c, turns: c.turns.map(t => ({ ...t, audio: undefined })), orgName: state.orgs[c.orgId]?.name }));
        return send(res, 200, { calls: live });
      }
      throw httpErr(404, 'Not found');
    }

    if (p.startsWith('/statement/')) {
      const html = statementHtml(p.split('/')[2]);
      if (!html) { res.writeHead(404); return res.end('Statement not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (p === '/' && serveStatic(res, 'index.html')) return;
    if (p === '/app' && serveStatic(res, 'app.html')) return;
    if (p === '/interpreter' && serveStatic(res, 'interpreter.html')) return;
    if (serveStatic(res, p.slice(1))) return;
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
  } catch (e) {
    const status = e.status && e.status < 600 ? (e.status >= 500 && e.body ? 502 : e.status) : 500;
    if (status >= 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message });
  }
});

// Auto-run the idempotent Stripe setup on boot (so a fresh deploy needs only env vars)
async function autoSetup() {
  if (!process.env.STRIPE_SECRET_KEY || stripeCfg()) return;
  try {
    process.env.APP_URL = APP_URL;
    await require('./scripts/setup-stripe').run();
    console.log('  Stripe auto-setup complete');
  } catch (e) { console.error('  Stripe auto-setup failed:', e.message); }
}

server.listen(PORT, async () => {
  await autoSetup();
  console.log(`\n  Dubhashi running → ${APP_URL}`);
  console.log(`  Stripe: ${stripeReady() ? 'ready' : 'NOT configured (set STRIPE_SECRET_KEY, run npm run setup)'} · webhook signature: ${process.env.STRIPE_WEBHOOK_SECRET ? 'verified' : 'NOT verified (set STRIPE_WEBHOOK_SECRET)'}`);
  console.log(`  AI: ${ai.aiReady() ? 'OpenAI connected' : 'demo mode (set OPENAI_API_KEY for real speech + translation)'} · 1 billed minute = ${DEMO_MINUTE_SECONDS}s\n`);
});
