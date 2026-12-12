// Minimal Stripe REST client + webhook verification (zero dependencies, Node 18+)
const crypto = require('crypto');

const API_BASE = () => process.env.STRIPE_API_BASE || 'https://api.stripe.com';

function encode(obj, prefix, out = []) {
  if (obj === undefined || obj === null) return out;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => encode(v, `${prefix}[${i}]`, out));
  } else if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) encode(v, prefix ? `${prefix}[${k}]` : k, out);
  } else {
    out.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(obj))}`);
  }
  return out;
}

class StripeError extends Error {
  constructor(status, body) {
    super((body && body.error && body.error.message) || `Stripe HTTP ${status}`);
    this.status = status;
    this.body = body;
    this.code = body && body.error && body.error.code;
  }
}

async function request(method, path, params, { idempotencyKey } = {}) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  let url = API_BASE() + path;
  const headers = { Authorization: `Bearer ${key}` };
  if (process.env.STRIPE_API_VERSION) headers['Stripe-Version'] = process.env.STRIPE_API_VERSION;
  let body;
  if (params && (method === 'GET' || method === 'DELETE')) {
    const qs = encode(params).join('&');
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  } else if (params) {
    body = encode(params).join('&');
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
  }
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(url, { method, headers, body });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new StripeError(res.status, json);
  return json;
}

const stripe = {
  get: (p, params) => request('GET', p, params),
  post: (p, params, opts) => request('POST', p, params, opts),
  del: (p, params) => request('DELETE', p, params),
};

// Verify Stripe-Signature header: t=...,v1=...
function verifyWebhook(rawBody, header, secret, toleranceSec = 600) {
  if (!secret) return JSON.parse(rawBody); // dev mode: no verification
  if (!header) throw new Error('Missing Stripe-Signature header');
  const parts = Object.create(null);
  const v1s = [];
  for (const kv of header.split(',')) {
    const [k, v] = kv.split('=');
    if (k === 'v1') v1s.push(v); else parts[k] = v;
  }
  const t = parts.t;
  if (!t || !v1s.length) throw new Error('Malformed Stripe-Signature header');
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`, 'utf8').digest('hex');
  const ok = v1s.some(sig => sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)));
  if (!ok) throw new Error('Webhook signature verification failed');
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) throw new Error('Webhook timestamp outside tolerance');
  return JSON.parse(rawBody);
}

module.exports = { stripe, verifyWebhook, encode, StripeError };
