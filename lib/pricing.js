// Single source of truth for Dubhashi pricing (USD cents).
// Market reference: US OPI ~$1.04/min on GSA schedule, posted rates $2–4/min; Dubhashi undercuts with AI for routine talk.
const PRICING = {
  currency: 'usd',
  ai: {
    key: 'ai',
    label: 'AI interpreter minute',
    lookup_key: 'dubhashi_ai_minute',
    event_name: 'dubhashi_ai_minutes',
    unit_amount: 25, // $0.25 / min
  },
  human: {
    key: 'human',
    label: 'Certified human interpreter minute',
    lookup_key: 'dubhashi_human_minute',
    event_name: 'dubhashi_human_minutes',
    // graduated volume tiers
    tiers: [
      { up_to: 1000, unit_amount: 95 }, // $0.95 / min for the first 1,000 min each month
      { up_to: 'inf', unit_amount: 75 }, // $0.75 / min after that
    ],
  },
  after: {
    key: 'after',
    label: 'After-hours human interpreter minute',
    lookup_key: 'dubhashi_human_afterhours_minute',
    event_name: 'dubhashi_afterhours_minutes',
    unit_amount: 145, // $1.45 / min (nights, weekends in the customer's own timezone)
  },
};

// Local estimate for a period (mirrors Stripe's graduated tiers)
function estimateCents({ ai = 0, human = 0, after = 0 }) {
  const aiC = ai * PRICING.ai.unit_amount;
  let humanC = 0, left = human, prev = 0;
  for (const t of PRICING.human.tiers) {
    const cap = t.up_to === 'inf' ? Infinity : t.up_to - prev;
    const n = Math.min(left, cap);
    humanC += n * t.unit_amount;
    left -= n;
    prev = t.up_to === 'inf' ? prev : t.up_to;
    if (left <= 0) break;
  }
  const afterC = after * PRICING.after.unit_amount;
  return { ai: aiC, human: humanC, after: afterC, total: aiC + humanC + afterC };
}

const fmt = c => `$${(c / 100).toFixed(2)}`;

module.exports = { PRICING, estimateCents, fmt };
