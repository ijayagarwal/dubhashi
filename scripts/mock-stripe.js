#!/usr/bin/env node
// Offline mock of the Stripe endpoints Dubhashi uses — for local testing without network.
// Usage: MOCK_PORT=12111 APP_WEBHOOK=http://localhost:4242/webhook WHSEC=whsec_test node scripts/mock-stripe.js
// Then run the app with STRIPE_API_BASE=http://localhost:12111 STRIPE_SECRET_KEY=sk_test_mock STRIPE_WEBHOOK_SECRET=whsec_test
const http = require('http');
const crypto = require('crypto');
const PORT = Number(process.env.MOCK_PORT || 12111);
const HOOK = process.env.APP_WEBHOOK || 'http://localhost:4242/webhook';
const WHSEC = process.env.WHSEC || 'whsec_test';
let n = 0; const mk = p => `${p}_mock${(++n).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const db = { clocks: {}, customers: {}, sessions: {}, subs: {}, meters: {}, prices: {}, products: {}, events: [], invoices: {}, items: [] };

function parseForm(s) {
  const out = {};
  for (const kv of s.split('&').filter(Boolean)) {
    const [k, v] = kv.split('=').map(decodeURIComponent);
    const keys = k.replace(/\]/g, '').split('[');
    let o = out;
    keys.forEach((key, i) => {
      if (i === keys.length - 1) o[key] = v;
      else { o[key] = o[key] || (/^\d+$/.test(keys[i + 1]) ? [] : {}); o = o[key]; }
    });
  }
  return out;
}
async function hook(type, object, extra = {}) {
  const evt = { id: mk('evt'), type, data: { object, ...extra }, created: Math.floor(Date.now() / 1000) };
  const body = JSON.stringify(evt); const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex');
  try { await fetch(HOOK, { method: 'POST', headers: { 'Stripe-Signature': `t=${t},v1=${sig}`, 'Content-Type': 'application/json' }, body }); } catch (e) { console.log('hook fail', e.message); }
}
const PRICE_AMT = { ai: 25, human: 95, after: 145 };
function usageFor(cus) {
  const u = {}; for (const e of db.events) if (e.payload.stripe_customer_id === cus && !e.cancelled && !e.invoiced) u[e.event_name] = (u[e.event_name] || 0) + Number(e.payload.value);
  return u;
}
function buildLines(sub) {
  const u = usageFor(sub.customer);
  return sub.items.data.filter(it => db.prices[it.price.id]).map(it => {
    const price = db.prices[it.price.id]; const meter = Object.values(db.meters).find(m => m.id === price.recurring.meter);
    const q = u[meter.event_name] || 0;
    let amt = 0;
    if (price.tiers) { let left = q, prev = 0; for (const t of price.tiers) { const cap = t.up_to === 'inf' ? Infinity : Number(t.up_to) - prev; const k = Math.min(left, cap); amt += k * Number(t.unit_amount); left -= k; if (t.up_to !== 'inf') prev = Number(t.up_to); } }
    else amt = q * Number(price.unit_amount);
    return { description: `${q} × ${price.nickname}`, quantity: q, amount: amt };
  });
}
function invoiceObj(sub, status) {
  const lines = buildLines(sub);
  const total = lines.reduce((a, l) => a + l.amount, 0);
  const credit = Math.min(1000, total);
  const inv = { id: mk('in'), object: 'invoice', customer: sub.customer, subscription: sub.id, status, billing_reason: 'subscription_cycle', total, subtotal: total, amount_due: total - credit, amount_paid: 0, currency: 'usd', lines: { data: lines }, created: Math.floor(Date.now() / 1000), number: null, hosted_invoice_url: 'https://invoice.stripe.com/mock', invoice_pdf: 'https://pay.stripe.com/mock.pdf', metadata: {} };
  db.invoices[inv.id] = inv; return inv;
}
async function advance(clock, to) {
  clock.status = 'advancing';
  setTimeout(async () => {
    const from = clock.frozen_time; clock.frozen_time = to; clock.status = 'ready';
    for (const cus of Object.values(db.customers).filter(c => c.test_clock === clock.id)) {
      for (const sub of Object.values(db.subs).filter(s => s.customer === cus.id)) {
        if (from < sub.current_period_end && to >= sub.current_period_end) {
          const inv = invoiceObj(sub, 'draft'); await hook('invoice.created', inv);
        }
        if (to >= sub.current_period_end + 3600) {
          for (const inv of Object.values(db.invoices).filter(i => i.subscription === sub.id && i.status === 'draft')) {
            const lines = buildLines(sub); inv.lines.data = [...lines, ...db.items.filter(x => x.invoice === inv.id)];
            inv.total = lines.reduce((a, l) => a + l.amount, 0); inv.amount_due = Math.max(0, inv.total - 1000);
            db.events.filter(e => e.payload.stripe_customer_id === cus.id).forEach(e => (e.invoiced = true));
            inv.status = 'open'; inv.number = 'DUB-' + (++n); await hook('invoice.finalized', inv);
            if (cus.failing) { await hook('invoice.payment_failed', inv); }
            else { inv.status = 'paid'; inv.amount_paid = inv.amount_due; await hook('invoice.paid', inv); }
          }
          sub.current_period_start = sub.current_period_end; sub.current_period_end += 30 * 86400;
        }
      }
    }
    await hook('test_helpers.test_clock.ready', clock);
  }, 800);
}
const routes = [
  ['POST', /^\/v1\/test_helpers\/test_clocks$/, b => { const c = { id: mk('clock'), object: 'test_helpers.test_clock', frozen_time: Number(b.frozen_time), status: 'ready', name: b.name }; db.clocks[c.id] = c; return c; }],
  ['GET', /^\/v1\/test_helpers\/test_clocks\/([^/]+)$/, (b, m) => db.clocks[m[1]]],
  ['POST', /^\/v1\/test_helpers\/test_clocks\/([^/]+)\/advance$/, (b, m) => { const c = db.clocks[m[1]]; advance(c, Number(b.frozen_time)); return { ...c, status: 'advancing' }; }],
  ['POST', /^\/v1\/customers$/, b => { const c = { id: mk('cus'), object: 'customer', ...b }; db.customers[c.id] = c; return c; }],
  ['POST', /^\/v1\/customers\/([^/]+)$/, (b, m) => Object.assign(db.customers[m[1]], b)],
  ['POST', /^\/v1\/checkout\/sessions$/, b => { const s = { id: mk('cs'), object: 'checkout.session', ...b, status: 'open', url: `http://localhost:${PORT}/pay/`, subscription: null }; s.url += s.id; db.sessions[s.id] = s; return s; }],
  ['GET', /^\/v1\/checkout\/sessions\/([^/]+)$/, (b, m) => db.sessions[m[1]]],
  ['GET', /^\/v1\/subscriptions\/([^/]+)$/, (b, m) => db.subs[m[1]]],
  ['POST', /^\/v1\/subscriptions\/([^/]+)$/, (b, m) => Object.assign(db.subs[m[1]], b)],
  ['POST', /^\/v1\/billing\/credit_grants$/, b => ({ id: mk('credgr'), object: 'billing.credit_grant', ...b })],
  ['POST', /^\/v1\/billing\/meter_events$/, b => { if (!db.customers[b.payload.stripe_customer_id]) throw [400, 'No such customer']; db.events.push({ ...b }); return { object: 'billing.meter_event', ...b }; }],
  ['POST', /^\/v1\/billing\/meter_event_adjustments$/, b => { const e = db.events.find(x => x.identifier === b.cancel.identifier); if (e) e.cancelled = true; return { object: 'billing.meter_event_adjustment', status: 'pending', ...b }; }],
  ['POST', /^\/v1\/invoices\/create_preview$/, b => { const sub = db.subs[b.subscription]; const lines = buildLines(sub); const total = lines.reduce((a, l) => a + l.amount, 0); return { total, subtotal: total, amount_due: Math.max(0, total - 1000), currency: 'usd', lines: { data: lines } }; }],
  ['GET', /^\/v1\/invoices$/, b => ({ data: Object.values(db.invoices).filter(i => i.customer === b.customer && (!b.status || i.status === b.status)) })],
  ['POST', /^\/v1\/invoices\/([^/]+)\/pay$/, async (b, m) => { const inv = db.invoices[m[1]]; const cus = db.customers[inv.customer]; if (cus.failing) throw [402, 'Your card was declined.']; inv.status = 'paid'; inv.amount_paid = inv.amount_due; await hook('invoice.paid', inv); return inv; }],
  ['POST', /^\/v1\/invoices\/([^/]+)$/, (b, m) => Object.assign(db.invoices[m[1]], b)],
  ['POST', /^\/v1\/invoiceitems$/, b => { const it = { id: mk('ii'), ...b, amount: Number(b.amount) }; db.items.push(it); return it; }],
  ['POST', /^\/v1\/credit_notes$/, async b => { const cn = { id: mk('cn'), number: 'CN-' + (++n), total: Number(b.lines[0].unit_amount), customer: db.invoices[b.invoice].customer }; await hook('credit_note.created', cn); return cn; }],
  ['POST', /^\/v1\/billing_portal\/sessions$/, b => ({ url: 'https://billing.stripe.com/p/session/mock' })],
  ['POST', /^\/v1\/payment_methods\/([^/]+)\/attach$/, (b, m) => { db.customers[b.customer].failing = m[1].includes('Fail'); return { id: mk('pm') }; }],
  // mock OpenAI (for offline video capture): summaries only
  ['POST', /^\/v1\/chat\/completions$/, () => ({ choices: [{ message: { content: '• 71-year-old Punjabi-speaking patient, short of breath for 2 days; takes a diabetes tablet.\n• Consent given for contrast scan; 5 mg analgesia explained.\n• PENICILLIN ALLERGY disclosed — confirmed by certified interpreter.\nFlagged: Consent, Medication dose, Allergy\nInterpreting QA: 9/10 — high-stakes lines human-certified.' } }] })],
  // setup script endpoints
  ['GET', /^\/v1\/billing\/meters$/, () => ({ data: Object.values(db.meters), has_more: false })],
  ['POST', /^\/v1\/billing\/meters$/, b => { const m = { id: mk('mtr'), status: 'active', ...b }; db.meters[m.id] = m; return m; }],
  ['GET', /^\/v1\/prices$/, b => ({ data: Object.values(db.prices).filter(p => (b.lookup_keys || []).includes(p.lookup_key)) })],
  ['POST', /^\/v1\/prices$/, b => { const p = { id: mk('price'), ...b }; db.prices[p.id] = p; return p; }],
  ['GET', /^\/v1\/products$/, () => ({ data: Object.values(db.products) })],
  ['POST', /^\/v1\/products$/, b => { const p = { id: mk('prod'), ...b }; db.products[p.id] = p; return p; }],
  ['POST', /^\/v1\/billing_portal\/configurations$/, () => ({ id: mk('bpc') })],
];
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/pay/')) { // simulate customer completing Checkout
    const s = db.sessions[url.pathname.split('/')[2]];
    const sub = { id: mk('sub'), object: 'subscription', customer: s.customer, status: 'active', current_period_start: Math.floor(Date.now() / 1000), current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, items: { data: s.line_items.map(li => ({ id: mk('si'), price: { id: li.price } })) } };
    db.subs[sub.id] = sub; s.status = 'complete'; s.subscription = sub.id;
    await hook('checkout.session.completed', s);
    res.writeHead(302, { Location: s.success_url.replace('{CHECKOUT_SESSION_ID}', s.id) }); return res.end();
  }
  let body = ''; for await (const c of req) body += c;
  const b = req.method === 'GET' ? parseForm(url.search.slice(1)) : (req.headers['content-type'] || '').includes('json') ? {} : parseForm(body);
  for (const [meth, re, fn] of routes) {
    const m = url.pathname.match(re);
    if (m && meth === req.method) {
      try { const out = await fn(b, m); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(out || {})); }
      catch (e) { const [st, msg] = Array.isArray(e) ? e : [500, e.message]; res.writeHead(st); return res.end(JSON.stringify({ error: { message: msg } })); }
    }
  }
  console.log('mock 404', req.method, url.pathname);
  res.writeHead(404); res.end(JSON.stringify({ error: { message: 'mock: no route ' + url.pathname } }));
}).listen(PORT, () => console.log('mock stripe on', PORT));
