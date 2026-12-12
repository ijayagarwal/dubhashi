// Scripted demo lines with reviewed translations. Used in demo mode (no OpenAI key),
// and offered as one-tap "demo script" chips in the console so a stage demo never depends on venue Wi-Fi.
const LINES = [
  { speaker: 'staff', lang: 'pa', en: "Hello, I'm the nurse looking after you tonight. What is your name?",
    tr: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ, ਮੈਂ ਅੱਜ ਰਾਤ ਤੁਹਾਡੀ ਦੇਖਭਾਲ ਕਰਨ ਵਾਲੀ ਨਰਸ ਹਾਂ। ਤੁਹਾਡਾ ਨਾਮ ਕੀ ਹੈ?',
    back: "Hello, I am the nurse who will look after you tonight. What is your name?" },
  { speaker: 'client', lang: 'pa', src: 'ਮੇਰਾ ਨਾਮ ਗੁਰਮੀਤ ਕੌਰ ਹੈ। ਮੈਨੂੰ ਦੋ ਦਿਨਾਂ ਤੋਂ ਸਾਹ ਚੜ੍ਹਦਾ ਹੈ।',
    en: 'My name is Gurmeet Kaur. I have been short of breath for two days.' },
  { speaker: 'staff', lang: 'pa', en: 'Do you take any medicines at home?',
    tr: 'ਕੀ ਤੁਸੀਂ ਘਰ ਵਿੱਚ ਕੋਈ ਦਵਾਈ ਲੈਂਦੇ ਹੋ?', back: 'Do you take any medicine at home?' },
  { speaker: 'client', lang: 'pa', src: 'ਹਾਂ ਜੀ, ਮੈਂ ਸ਼ੂਗਰ ਦੀ ਗੋਲੀ ਲੈਂਦੀ ਹਾਂ।', en: 'Yes, I take a tablet for diabetes.' },
  { speaker: 'staff', lang: 'pa', en: 'We need your consent for a scan with contrast dye, and we will give you 5 mg of medicine for the pain.',
    tr: 'ਸਾਨੂੰ ਡਾਈ ਵਾਲੇ ਸਕੈਨ ਲਈ ਤੁਹਾਡੀ ਸਹਿਮਤੀ ਚਾਹੀਦੀ ਹੈ, ਅਤੇ ਅਸੀਂ ਦਰਦ ਲਈ ਤੁਹਾਨੂੰ 5 ਮਿਲੀਗ੍ਰਾਮ ਦਵਾਈ ਦੇਵਾਂਗੇ।',
    back: 'We need your consent for the scan with dye, and we will give you 5 milligrams of medicine for the pain.' },
  { speaker: 'client', lang: 'pa', src: 'ਹਾਂ ਜੀ, ਮੈਂ ਸਹਿਮਤ ਹਾਂ। ਪਰ ਮੈਨੂੰ ਪੈਨਸਿਲਿਨ ਤੋਂ ਐਲਰਜੀ ਹੈ।',
    en: 'Yes, I agree. But I am allergic to penicillin.' },
];
const norm = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function lookup(text, from, to) {
  const n = norm(text);
  for (const l of LINES) {
    if (from === 'en' && norm(l.en) === n && l.tr && to === l.lang) return { translation: l.tr, back_translation: l.back || l.en };
    if (l.src && from === l.lang && norm(l.src) === n && to === 'en') return { translation: l.en, back_translation: l.en };
  }
  return null;
}
const chips = lang => LINES.filter(l => l.lang === lang).map(l => ({ speaker: l.speaker, text: l.speaker === 'staff' ? l.en : l.src, hint: l.speaker === 'client' ? l.en : '' }));
module.exports = { LINES, lookup, chips };
