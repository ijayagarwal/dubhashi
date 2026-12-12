// AI interpreting pipeline: speech -> text -> faithful translation + risk triage -> speech
// Uses OpenAI REST directly (no SDK). Falls back to a deterministic demo mode with no key.

const LANGS = {
  en: { name: 'English', native: 'English' },
  ta: { name: 'Tamil', native: 'தமிழ்' },
  pa: { name: 'Punjabi', native: 'ਪੰਜਾਬੀ' },
  bn: { name: 'Bengali', native: 'বাংলা' },
  gu: { name: 'Gujarati', native: 'ગુજરાતી' },
  hi: { name: 'Hindi', native: 'हिन्दी' },
  ur: { name: 'Urdu', native: 'اردو' },
  ml: { name: 'Malayalam', native: 'മലയാളം' },
  te: { name: 'Telugu', native: 'తెలుగు' },
  mr: { name: 'Marathi', native: 'मराठी' },
};

const OPENAI = () => process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const aiReady = () => !!process.env.OPENAI_API_KEY;

// High-stakes moments where AI must hand over to a certified human (deterministic safety net on top of the model)
const RISK_PATTERNS = [
  [/consent|sign (the|this) form|agree to (the )?(surgery|procedure|operation)/i, 'Consent'],
  [/\b(surgery|operation|anaesthe|anesthe|biopsy|chemo)/i, 'Procedure'],
  [/\b\d+\s?(mg|ml|mcg|units?)\b|dose|dosage|tablets? (a|per) day|insulin|warfarin/i, 'Medication dose'],
  [/diagnos|cancer|tumou?r|terminal|positive for|scan shows/i, 'Diagnosis'],
  [/allerg/i, 'Allergy'],
  [/pregnan|miscarr|bleeding/i, 'Pregnancy / bleeding'],
  [/chest pain|can'?t breathe|stroke|unconscious|suicid|kill myself|self.?harm/i, 'Emergency / safeguarding'],
  [/\b(court|lawyer|solicitor|police|arrest|statement|testify|testimony|asylum|visa|deport)/i, 'Legal'],
  [/abuse|hit me|hurts me|domestic|safeguard/i, 'Safeguarding'],
];

function ruleRisk(text) {
  const reasons = [];
  for (const [re, label] of RISK_PATTERNS) if (re.test(text) && !reasons.includes(label)) reasons.push(label);
  return reasons;
}

async function openaiJSON(path, body) {
  const res = await fetch(OPENAI() + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) { const e = new Error(`OpenAI ${res.status}: ${text.slice(0, 300)}`); e.status = res.status; throw e; }
  return JSON.parse(text);
}

async function withModels(models, fn) {
  let lastErr;
  for (const m of models.filter(Boolean)) {
    try { return await fn(m); } catch (e) {
      lastErr = e;
      if (!(e.status === 400 || e.status === 404 || e.status === 403)) throw e; // only fall through on model errors
    }
  }
  throw lastErr;
}

async function transcribe(buffer, mime = 'audio/webm', lang) {
  if (!aiReady()) throw new Error('Speech needs OPENAI_API_KEY. Type the sentence instead (demo mode).');
  const ext = mime.includes('mp4') || mime.includes('m4a') ? 'mp4' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : mime.includes('mpeg') ? 'mp3' : 'webm';
  return withModels([process.env.OPENAI_STT_MODEL || 'gpt-4o-transcribe', 'whisper-1'], async model => {
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type: mime }), `turn.${ext}`);
    fd.append('model', model);
    if (lang && lang !== 'auto') fd.append('language', lang);
    const res = await fetch(OPENAI() + '/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: fd,
    });
    const text = await res.text();
    if (!res.ok) { const e = new Error(`OpenAI STT ${res.status}: ${text.slice(0, 300)}`); e.status = res.status; throw e; }
    return JSON.parse(text).text || '';
  });
}

const SYSTEM = `You are Dubhashi, a professional medical and public-service interpreter between English and Indian languages.
Rules:
- Interpret FAITHFULLY in the first person, exactly as said. Never add advice, never omit, never soften.
- Keep register, numbers, drug names, doses and units exactly.
- If the source is unclear, translate what you can and add "[unclear]".
- Write the translation in the target language's native script.
- Also give a back-translation into English of YOUR translation, so the clinician can verify it.
- Triage risk: "high" if the utterance involves consent, diagnosis, procedures, medication doses, allergies, pregnancy, emergencies, safeguarding, self-harm, or legal rights/testimony. "medium" for symptoms and history. "low" for logistics (appointments, directions, names, greetings).
Reply ONLY with JSON: {"translation": string, "back_translation": string, "risk": "low"|"medium"|"high", "risk_reasons": string[]}`;

const phrasebook = require('./phrasebook');

async function translate({ text, from, to, history = [] }) {
  // Risk rules run on the English side (source or reviewed translation)
  const pb = phrasebook.lookup(text, from, to);
  const rules = ruleRisk(text + ' ' + (pb ? pb.translation + ' ' + pb.back_translation : ''));
  if (pb && (!aiReady() || process.env.PHRASEBOOK_FIRST !== 'false')) {
    return { ...pb, risk: rules.length ? 'high' : 'low', risk_reasons: rules, model: 'phrasebook (reviewed)' };
  }
  if (!aiReady()) {
    return {
      translation: `[demo · ${LANGS[to]?.name || to}] ${text}`,
      back_translation: text,
      risk: rules.length ? 'high' : 'low',
      risk_reasons: rules,
      model: 'demo',
    };
  }
  const ctx = history.slice(-6).map(t => `${t.speaker === 'staff' ? 'Clinician/officer' : 'Client'}: ${t.original}`).join('\n');
  const out = await withModels([process.env.OPENAI_TEXT_MODEL || 'gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o'], model =>
    openaiJSON('/chat/completions', {
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `Recent context (do not translate):\n${ctx || '(start of call)'}\n\nTranslate from ${LANGS[from]?.name || from} to ${LANGS[to]?.name || to}:\n"""${text}"""` },
      ],
    }).then(r => ({ ...JSON.parse(r.choices[0].message.content), model })));
  const reasons = Array.from(new Set([...(out.risk_reasons || []), ...rules]));
  const risk = rules.length ? 'high' : (out.risk || 'low');
  return { translation: out.translation || '', back_translation: out.back_translation || '', risk, risk_reasons: reasons, model: out.model };
}

async function tts(text) {
  if (!aiReady() || !text) return null;
  try {
    return await withModels([process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts', 'tts-1'], async model => {
      const res = await fetch(OPENAI() + '/audio/speech', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, voice: process.env.OPENAI_TTS_VOICE || 'alloy', input: text.slice(0, 1500), response_format: 'mp3' }),
      });
      if (!res.ok) { const e = new Error(`OpenAI TTS ${res.status}`); e.status = res.status; throw e; }
      return 'data:audio/mpeg;base64,' + Buffer.from(await res.arrayBuffer()).toString('base64');
    });
  } catch (e) {
    console.warn('[ai] tts failed:', e.message);
    return null;
  }
}

async function summarize(call) {
  const lines = call.turns.map(t => `${t.speaker === 'staff' ? 'Staff' : 'Client'} (${t.by}): ${t.speaker === 'staff' ? t.original : (t.back_translation || t.translation)}`).join('\n');
  const flagged = call.turns.filter(t => t.risk === 'high').map(t => t.risk_reasons.join(', '));
  if (!aiReady() || !call.turns.length) {
    return `${call.turns.length} turns interpreted (${LANGS[call.language]?.name}).` + (flagged.length ? ` High-stakes moments: ${[...new Set(flagged.flat())].join('; ')}.` : ' No high-stakes moments.');
  }
  try {
    const r = await withModels([process.env.OPENAI_TEXT_MODEL || 'gpt-4o-mini', 'gpt-4.1-mini'], model => openaiJSON('/chat/completions', {
      model, temperature: 0.2,
      messages: [
        { role: 'system', content: 'Write a 3-bullet English summary of this interpreted encounter for the case notes, then one line "Flagged:" listing any high-stakes moments, then "Interpreting QA:" with a 1-10 score and a short reason. Be factual. Under 90 words.' },
        { role: 'user', content: lines },
      ],
    }));
    return r.choices[0].message.content.trim();
  } catch (e) {
    return `${call.turns.length} turns interpreted. (Summary unavailable: ${e.message.slice(0, 80)})`;
  }
}

module.exports = { LANGS, aiReady, transcribe, translate, tts, summarize, ruleRisk };
