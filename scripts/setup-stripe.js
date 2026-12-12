#!/usr/bin/env node
// One-time Stripe sandbox setup: product, 3 billing meters, 3 metered prices (one graduated-tiered),
// and a Customer Portal configuration. Idempotent: safe to run again.
// Usage: node scripts/setup-stripe.js
const fs = require('fs');
const path = require('path');
require('../lib/env').loadEnv();
const { stripe } = require('../lib/stripe');
const { PRICING } = require('../lib/pricing');

const OUT = path.join(__dirname, '..', 'data', 'stripe-config.json');

async function findMeter(eventName) {
  let starting_after;
  for (;;) {
    const page = await stripe.get('/v1/billing/meters', { limit: 100, starting_after });
    const m = page.data.find(x => x.event_name === eventName);
    if (m) return m;
    if (!page.has_more) return null;
    starting_after = page.data[page.data.length - 1].id;
  }
}

async function ensureMeter(p) {
  let m = await findMeter(p.event_name);
  if (m && m.status !== 'active') {
    m = await stripe.post(`/v1/billing/meters/${m.id}/reactivate`, {});
  }
  if (!m) {
    m = await stripe.post('/v1/billing/meters', {
      display_name: p.label + 's',
      event_name: p.event_name,
      default_aggregation: { formula: 'sum' },
      customer_mapping: { event_payload_key: 'stripe_customer_id', type: 'by_id' },
      value_settings: { event_payload_key: 'value' },
    });
    console.log('  created meter', m.id, p.event_name);
  } else console.log('  meter exists', m.id, p.event_name);
  return m;
}

async function ensurePrice(p, productId, meterId) {
  const existing = await stripe.get('/v1/prices', { lookup_keys: [p.lookup_key], active: true, limit: 1 });
  const found = existing.data[0];
  if (found && found.recurring && found.recurring.meter === meterId) {
    console.log('  price exists', found.id, p.lookup_key);
    return found;
  }
  const base = {
    currency: PRICING.currency,
    product: productId,
    nickname: p.label,
    lookup_key: p.lookup_key,
    transfer_lookup_key: true,
    recurring: { interval: 'month', usage_type: 'metered', meter: meterId },
    metadata: { dubhashi_kind: p.key },
  };
  const params = p.tiers
    ? { ...base, billing_scheme: 'tiered', tiers_mode: 'graduated', tiers: p.tiers }
    : { ...base, billing_scheme: 'per_unit', unit_amount: p.unit_amount };
  const price = await stripe.post('/v1/prices', params);
  console.log('  created price', price.id, p.lookup_key);
  return price;
}

async function ensureProduct() {
  const search = await stripe.get('/v1/products', { limit: 100, active: true });
  const found = search.data.find(p => p.metadata && p.metadata.dubhashi === 'interpreting');
  if (found) { console.log('  product exists', found.id); return found; }
  const prod = await stripe.post('/v1/products', {
    name: 'Dubhashi — Indian-language interpreting',
    description: 'On-demand AI + certified human interpreters for Tamil, Punjabi, Bengali, Gujarati, Hindi, Urdu and more. Billed per minute connected.',
    metadata: { dubhashi: 'interpreting' },
    unit_label: 'minute',
  });
  console.log('  created product', prod.id);
  return prod;
}

async function ensurePortal(returnUrl) {
  try {
    const cfg = await stripe.post('/v1/billing_portal/configurations', {
      business_profile: { headline: 'Dubhashi — manage your interpreting account' },
      features: {
        payment_method_update: { enabled: true },
        invoice_history: { enabled: true },
        customer_update: { enabled: true, allowed_updates: ['email', 'address', 'tax_id'] },
      },
      default_return_url: returnUrl,
    });
    console.log('  created portal configuration', cfg.id);
    return cfg.id;
  } catch (e) {
    console.warn('  (portal configuration skipped:', e.message, ') — enable the Customer Portal in Dashboard > Settings > Billing');
    return null;
  }
}

async function run() {
  if (!process.env.STRIPE_SECRET_KEY || !/^(sk|rk)_test/.test(process.env.STRIPE_SECRET_KEY)) {
    throw new Error('Set STRIPE_SECRET_KEY=sk_test_... (sandbox keys only).');
  }
  console.log('Setting up Stripe sandbox for Dubhashi…');
  const product = await ensureProduct();
  const cfg = { product: product.id, meters: {}, prices: {} };
  for (const k of ['ai', 'human', 'after']) {
    const p = PRICING[k];
    const meter = await ensureMeter(p);
    const price = await ensurePrice(p, product.id, meter.id);
    cfg.meters[k] = { id: meter.id, event_name: p.event_name };
    cfg.prices[k] = price.id;
  }
  const appUrl = process.env.APP_URL || 'http://localhost:4242';
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch {}
  cfg.portalConfiguration = prev.portalConfiguration || await ensurePortal(appUrl + '/app');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(cfg, null, 2));
  console.log('\nSaved', OUT);
  console.log(JSON.stringify(cfg, null, 2));
  console.log('\nNext: stripe listen --forward-to localhost:4242/webhook   then   npm start');
  return cfg;
}

module.exports = { run };
if (require.main === module) {
  run().catch(e => { console.error('Setup failed:', e.message, e.body ? JSON.stringify(e.body) : ''); process.exit(1); });
}
