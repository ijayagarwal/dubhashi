/* Dubhashi console — vanilla JS */
const $ = s => document.querySelector(s);
const api = async (path, opts = {}) => {
  const res = await fetch(path, { method: opts.method || (opts.body ? 'POST' : 'GET'), headers: opts.headers || (opts.body && !(opts.body instanceof Blob) ? { 'Content-Type': 'application/json' } : {}), body: opts.body instanceof Blob ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
};
const fmt = c => '$' + ((c || 0) / 100).toFixed(2);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function toast(msg, err) { const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), 4200); }

let CFG, ORG_ID, VIEW, ACTIVE_CALL = null, ES;
const seenTurns = new Map(); // turnId -> status

// ---------- pricing mirror ----------
function estimate(m) {
  const P = CFG.pricing; let h = 0, left = m.human || 0, prev = 0;
  for (const t of P.human.tiers) { const cap = t.up_to === 'inf' ? Infinity : t.up_to - prev; const n = Math.min(left, cap); h += n * t.unit_amount; left -= n; if (t.up_to !== 'inf') prev = t.up_to; if (left <= 0) break; }
  return (m.ai || 0) * P.ai.unit_amount + h + (m.after || 0) * P.after.unit_amount;
}

// ---------- audio ----------
const audioQ = []; let playing = false;
function playAudio(src) { if (!src) return; audioQ.push(src); if (!playing) nextAudio(); }
function nextAudio() { const s = audioQ.shift(); if (!s) { playing = false; return; } playing = true; const a = new Audio(s); a.onended = a.onerror = nextAudio; a.play().catch(nextAudio); }

// ---------- boot ----------
(async function boot() {
  CFG = await api('/api/config');
  $('#cfgPills').innerHTML = [
    `<span class="pill ${CFG.stripeReady ? 'ok' : 'bad'}"><span class="dot"></span>Stripe ${CFG.stripeReady ? 'sandbox' : 'not set up'}</span>`,
    `<span class="pill ${CFG.webhookVerified ? 'ok' : 'warn'}"><span class="dot"></span>Webhooks ${CFG.webhookVerified ? 'signed' : 'unsigned'}</span>`,
    `<span class="pill ${CFG.aiReady ? 'ok' : 'warn'}"><span class="dot"></span>${CFG.aiReady ? 'OpenAI live' : 'AI demo mode'}</span>`,
  ].join(' ');
  $('#cLang').innerHTML = Object.entries(CFG.langs).filter(([k]) => k !== 'en').map(([k, v]) => `<option value="${k}" ${k === 'pa' ? 'selected' : ''}>${v.name} · ${v.native}</option>`).join('');
  $('#mUnit').textContent = CFG.demoMinuteSeconds !== 60 ? `demo clock: 1 billed min = ${CFG.demoMinuteSeconds}s` : 'billed per started minute';
  const qs = new URLSearchParams(location.search);
  ORG_ID = qs.get('org') || localStorage.getItem('dubhashi_org');
  if (ORG_ID) {
    try {
      if (qs.get('checkout') === 'success') { VIEW = await api(`/api/orgs/${ORG_ID}/sync`, { body: { session_id: qs.get('session_id') } }); toast('Card saved with Stripe ✓'); }
      else VIEW = await api(`/api/orgs/${ORG_ID}`);
      localStorage.setItem('dubhashi_org', ORG_ID);
      history.replaceState(null, '', `/app?org=${ORG_ID}`);
      return showConsole();
    } catch (e) { localStorage.removeItem('dubhashi_org'); }
  }
  showOnboard();
})().catch(e => toast(e.message, true));

function showOnboard() {
  $('#onboard').classList.remove('hidden'); $('#console').classList.add('hidden');
  if (!CFG.stripeReady) { const w = $('#cfgWarn'); w.classList.remove('hidden'); w.textContent = 'Stripe is not configured: add STRIPE_SECRET_KEY to .env and run "npm run setup", then restart.'; }
}
$('#startCheckout').onclick = async () => {
  const [country, timezone] = $('#fCountry').value.split('|');
  $('#startCheckout').disabled = true; $('#startCheckout').textContent = 'Creating Stripe customer…';
  try {
    const r = await api('/api/orgs', { body: { name: $('#fName').value, email: $('#fEmail').value, sector: $('#fSector').value, country, timezone } });
    localStorage.setItem('dubhashi_org', r.orgId);
    location.href = r.url;
  } catch (e) { toast(e.message, true); $('#startCheckout').disabled = false; $('#startCheckout').textContent = 'Continue to Stripe Checkout →'; }
};

function showConsole() {
  $('#onboard').classList.add('hidden'); $('#console').classList.remove('hidden');
  ['#portalBtn', '#switchOrg'].forEach(s => $(s).classList.remove('hidden'));
  renderAll();
  connectStream();
  const live = VIEW.calls.find(c => ['live', 'waiting_human'].includes(c.status) && !c.seeded);
  if (live) openCall(live);
  if (VIEW.org.status === 'pending') setTimeout(async () => { VIEW = await api(`/api/orgs/${ORG_ID}/sync`, { body: {} }); renderAll(); }, 2500);
}
$('#switchOrg').onclick = () => { localStorage.removeItem('dubhashi_org'); location.href = '/app'; };

function connectStream() {
  ES = new EventSource(`/api/stream?org=${ORG_ID}`);
  ES.addEventListener('feed', e => { const it = JSON.parse(e.data); VIEW.feed.unshift(it); prependFeed(it); });
  ES.addEventListener('org', e => { VIEW.org = JSON.parse(e.data); renderOrg(); });
  ES.addEventListener('call', e => { const c = JSON.parse(e.data); upsertCall(c); if (ACTIVE_CALL && c.id === ACTIVE_CALL.id) { ACTIVE_CALL = { ...ACTIVE_CALL, ...c, turns: ACTIVE_CALL.turns }; renderLive(); } });
  ES.addEventListener('calls', e => { VIEW.calls = JSON.parse(e.data); refreshUsage(); renderCalls(); });
  ES.addEventListener('invoice', e => { const inv = JSON.parse(e.data); const i = VIEW.invoices.findIndex(x => x.id === inv.id); if (i >= 0) VIEW.invoices[i] = inv; else VIEW.invoices.unshift(inv); renderInvoices(); refreshUsage(); });
  ES.addEventListener('turn', e => {
    const { callId, turn } = JSON.parse(e.data);
    if (!ACTIVE_CALL || ACTIVE_CALL.id !== callId) return;
    const i = ACTIVE_CALL.turns.findIndex(t => t.id === turn.id);
    const prevStatus = seenTurns.get(turn.id);
    if (i >= 0) ACTIVE_CALL.turns[i] = turn; else ACTIVE_CALL.turns.push(turn);
    seenTurns.set(turn.id, turn.status);
    if (turn.status === 'delivered' && prevStatus !== 'delivered' && turn.audio) playAudio(turn.audio);
    renderTranscript();
    if (turn.risk === 'high' && ACTIVE_CALL.mode === 'ai' && ACTIVE_CALL.status === 'live') {
      $('#riskBar').classList.remove('hidden'); $('#riskWhy').textContent = '— ' + (turn.risk_reasons || []).join(', ');
      if ($('#cAuto').checked) escalate(`AI flagged: ${(turn.risk_reasons || []).join(', ') || 'high-stakes'}`);
    }
  });
}

// ---------- rendering ----------
function renderAll() { renderOrg(); renderCalls(); renderInvoices(); renderFeed(); refreshUsage(); }
function renderOrg() {
  const o = VIEW.org;
  $('#orgName').textContent = o.name;
  const st = { active: ['ok', 'Billing active'], pending: ['warn', 'Awaiting checkout'], past_due: ['bad', 'Payment failed'] }[o.status] || ['', o.status];
  $('#orgStatus').innerHTML = `<span class="pill ${st[0]}"><span class="dot"></span>${st[1]}</span>`;
  $('#pastDue').classList.toggle('hidden', o.status !== 'past_due');
  $('#periodLbl').textContent = o.periodEnd ? `period ends ${new Date(o.periodEnd * 1000).toLocaleDateString()}${o.cyclesClosed ? ` · ${o.cyclesClosed} closed` : ''}` : '';
  $('#creditLbl').textContent = o.pilotCreditId ? `🎁 ${fmt(CFG.pilotCreditCents)} pilot credit (Stripe credit grant) is applied to metered usage on the invoice.` : '';
  $('#closeBtn').disabled = !o.testClockId || o.status === 'pending';
  $('#startCall').disabled = o.status === 'pending';
}
function refreshUsage() {
  const u = { ai: 0, human: 0, after: 0 };
  for (const c of VIEW.calls) if (c.status === 'ended' && !c.invoiceId && c.billable) { u.ai += c.minutes.ai; u.human += c.minutes.human; u.after += c.minutes.after; }
  $('#kAi').textContent = u.ai; $('#kHuman').textContent = u.human; $('#kAfter').textContent = u.after;
  $('#kTotal').textContent = fmt(estimate(u));
}
function statusPill(c) {
  const m = { live: ['ok', 'live'], waiting_human: ['warn', 'waiting'], ended: ['', c.invoiceId ? 'invoiced' : 'unbilled'], voided: ['bad', 'voided'], credited: ['bad', 'credited'] }[c.status] || ['', c.status];
  return `<span class="pill ${m[0]}">${m[1]}</span>`;
}
function upsertCall(c) { const i = VIEW.calls.findIndex(x => x.id === c.id); if (i >= 0) VIEW.calls[i] = { ...VIEW.calls[i], ...c }; else VIEW.calls.unshift(c); refreshUsage(); renderCalls(); }
function renderCalls() {
  const rows = VIEW.calls.map(c => `<tr>
    <td><b>${esc(c.ref)}</b><div class="muted small">${new Date(c.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${c.seeded ? ' · sim' : ''}</div></td>
    <td>${esc(CFG.langs[c.language]?.name)}<div class="muted small">${esc(c.dept || '')}</div></td>
    <td class="num">${c.minutes?.ai ?? 0}</td><td class="num">${c.minutes?.human ?? 0}</td><td class="num">${c.minutes?.after ?? 0}</td>
    <td class="num">${c.status === 'ended' || c.status === 'credited' || c.status === 'voided' ? fmt(c.amountCents) : '—'}</td>
    <td>${statusPill(c)}${c.interpreterName ? `<div class="muted small">🎧 ${esc(c.interpreterName)}</div>` : ''}</td>
    <td style="white-space:nowrap">${c.summary ? `<button class="ghost small" onclick="toggleSum('${c.id}')">Notes</button>` : ''}
      ${c.status === 'ended' && c.billable && !c.disputed ? `<button class="ghost small" onclick="dispute('${c.id}')">Dispute</button>` : ''}</td>
  </tr>${c.summary ? `<tr id="sum_${c.id}" class="hidden"><td colspan="8"><div class="summary">${esc(c.summary)}</div></td></tr>` : ''}`).join('');
  $('#callsTbl').innerHTML = `<thead><tr><th>Call</th><th>Language</th><th class="num">AI</th><th class="num">Human</th><th class="num">After</th><th class="num">Value</th><th>Status</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="8"><div class="empty small">No calls yet. Start one above, or seed a month of traffic.</div></td></tr>'}</tbody>`;
}
window.toggleSum = id => $('#sum_' + id)?.classList.toggle('hidden');
window.dispute = async id => {
  const reason = prompt('Why is this call disputed?', 'Dropped audio — interpreter could not hear the patient');
  if (!reason) return;
  try { const c = await api(`/api/calls/${id}/dispute`, { body: { reason } }); upsertCall(c); toast(c.status === 'voided' ? 'Meter events cancelled — call never billed' : 'Credit note issued'); }
  catch (e) { toast(e.message, true); }
};
function renderInvoices() {
  const inv = VIEW.invoices.filter(i => i.status || i.total !== undefined);
  if (!inv.length) return;
  $('#invoices').innerHTML = `<table class="tbl"><thead><tr><th>Invoice</th><th>Status</th><th class="num">Total</th><th></th></tr></thead><tbody>${inv.map(i => {
    const cls = i.status === 'paid' ? 'ok' : i.status === 'open' ? 'warn' : i.status === 'draft' ? '' : 'bad';
    return `<tr><td><b>${esc(i.number || i.id)}</b><div class="muted small">${esc(i.billing_reason || '')}</div>
      ${(i.lines || []).filter(l => l.amount).map(l => `<div class="muted small">${esc(l.description)} — ${fmt(l.amount)}</div>`).join('')}</td>
      <td><span class="pill ${cls}">${esc(i.status || '…')}</span></td><td class="num"><b>${fmt(i.total)}</b>${i.amount_paid ? `<div class="muted small">paid ${fmt(i.amount_paid)}</div>` : ''}</td>
      <td style="white-space:nowrap">${i.hosted_invoice_url ? `<a href="${esc(i.hosted_invoice_url)}" target="_blank">Stripe ↗</a> ` : ''}${i.invoice_pdf ? `<a href="${esc(i.invoice_pdf)}" target="_blank">PDF</a> ` : ''}${i.stamped ? `<a href="/statement/${esc(i.id)}" target="_blank">Calls</a>` : ''}</td></tr>`;
  }).join('')}</tbody></table>`;
}
function feedHtml(it) {
  return `<div class="fi ${it.level}"><span class="src ${it.source}">${esc(it.source)}</span><span>${esc(it.text)}</span><time>${new Date(it.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time></div>`;
}
function renderFeed() { $('#feed').innerHTML = VIEW.feed.map(feedHtml).join('') || '<div class="empty small">Events from Stripe, webhooks and the AI will stream here.</div>'; }
function prependFeed(it) { const f = $('#feed'); if (f.querySelector('.empty')) f.innerHTML = ''; f.insertAdjacentHTML('afterbegin', feedHtml(it)); }

// ---------- live call ----------
$('#startCall').onclick = async () => {
  try {
    const c = await api(`/api/orgs/${ORG_ID}/calls`, { body: { language: $('#cLang').value, dept: $('#cDept').value, staffName: $('#cStaff').value, forceAfterHours: $('#cAfter').checked } });
    upsertCall(c); openCall(c);
  } catch (e) { toast(e.message, true); }
};
function openCall(c) {
  ACTIVE_CALL = c; seenTurns.clear(); (c.turns || []).forEach(t => seenTurns.set(t.id, t.status));
  $('#liveCard').classList.remove('hidden'); $('#newCallCard').classList.add('hidden');
  $('#riskBar').classList.add('hidden');
  renderLive(); renderTranscript();
  clearInterval(openCall._t); openCall._t = setInterval(tick, 500); tick();
}
function renderLive() {
  const c = ACTIVE_CALL; if (!c) return;
  const L = CFG.langs[c.language];
  $('#lRef').textContent = c.ref;
  $('#lLang').textContent = `${L.name} · ${L.native}`;
  $('#clientLangBtn').textContent = `Client speaks (${L.name})`;
  $('#lMode').innerHTML = c.mode === 'human' ? `<span class="pill human"><span class="dot live"></span>Certified human · ${esc(c.interpreterName)}</span>` : `<span class="pill ai"><span class="dot live"></span>AI interpreter</span>`;
  $('#waitBar').classList.toggle('hidden', c.status !== 'waiting_human');
  if (c.status !== 'live' && c.status !== 'waiting_human') closeLive();
  if (c.mode === 'human') $('#riskBar').classList.add('hidden');
  $('#manualEscalate').disabled = c.mode === 'human' || c.status === 'waiting_human';
  const lines = (CFG.demoLines || {})[c.language] || [];
  $('#chips').innerHTML = lines.length ? '<span class="muted small">Demo script:</span>' + lines.map((l, i) => `<button class="chip ${l.speaker}" data-i="${i}" title="${esc(l.hint || l.text)}">${l.speaker === 'staff' ? '🩺' : '🧑'} ${esc(l.text.length > 42 ? l.text.slice(0, 40) + '…' : l.text)}</button>`).join('') : '';
}
document.addEventListener('click', e => {
  const b = e.target.closest('.chip'); if (!b || !ACTIVE_CALL) return;
  const l = CFG.demoLines[ACTIVE_CALL.language][Number(b.dataset.i)];
  b.classList.add('used'); sendTurn(l.speaker, l.text);
});
function liveMinutes() {
  const c = ACTIVE_CALL, unit = CFG.demoMinuteSeconds * 1000, t = Date.now();
  const ai = Math.max(1, Math.ceil(((c.humanJoinedAt || t) - c.startedAt) / unit));
  const hm = c.humanJoinedAt ? Math.max(1, Math.ceil((t - c.humanJoinedAt) / unit)) : 0;
  return { ai, hm };
}
function tick() {
  const c = ACTIVE_CALL; if (!c) return;
  const s = Math.floor((Date.now() - c.startedAt) / 1000);
  $('#lTimer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  const { ai, hm } = liveMinutes();
  $('#mAi').textContent = ai; $('#mHuman').textContent = hm;
  const after = c.forceAfterHours;
  $('#mCost').textContent = fmt(estimate({ ai, human: after ? 0 : hm, after: after ? hm : 0 }));
  if (c.status === 'waiting_human') $('#waitT').textContent = Math.floor((Date.now() - c.humanRequestedAt) / 1000) + 's';
}
function renderTranscript() {
  const c = ACTIVE_CALL, L = CFG.langs[c.language];
  const el = $('#transcript');
  el.innerHTML = c.turns.map(t => {
    if (t.speaker === 'interpreter') return `<div class="bubble interpreter"><div class="who">🎧 Interpreter → ${t.audience === 'client' ? L.name + ' speaker' : 'staff'}</div><div class="tr">${esc(t.translation)}</div></div>`;
    const who = t.speaker === 'staff' ? `🩺 ${esc(c.staffName)} · English → ${L.name}` : `🧑 Client · ${L.name} → English`;
    const byTag = t.status === 'pending_review' ? '<span class="tag h">interpreter reviewing…</span>' : t.by === 'human' ? `<span class="tag h">✓ certified${t.edited ? ' · edited' : ''}</span>` : '<span class="tag">AI</span>';
    const risk = t.risk === 'high' ? `<span class="tag r">⚠ ${esc((t.risk_reasons || []).join(', ') || 'high-stakes')}</span>` : '';
    return `<div class="bubble ${t.speaker} ${t.risk === 'high' ? 'high' : ''} ${t.status === 'pending_review' ? 'pending' : ''}">
      <div class="who">${who} ${byTag} ${risk}</div>
      <div class="orig">“${esc(t.original)}”</div>
      <div class="tr">${esc(t.translation)}</div>
      ${t.speaker === 'staff' && t.back_translation ? `<div class="back">↩ back-translation: ${esc(t.back_translation)}</div>` : ''}
    </div>`;
  }).join('') || `<div class="empty small">The AI interpreter is on the line. Press a mic button, or type below.<br>Try: <i>"Has she taken any medication today?"</i> then <i>"We need your consent for surgery."</i></div>`;
  el.scrollTop = el.scrollHeight;
}
async function sendTurn(speaker, payload) {
  const btn = speaker === 'staff' ? $('#talkStaff') : $('#talkClient');
  const label = btn.innerHTML; btn.disabled = true; btn.innerHTML = '…interpreting';
  try {
    if (payload instanceof Blob) await api(`/api/calls/${ACTIVE_CALL.id}/turn?speaker=${speaker}`, { body: payload, headers: { 'Content-Type': payload.type || 'audio/webm' } });
    else await api(`/api/calls/${ACTIVE_CALL.id}/turn`, { body: { speaker, text: payload } });
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.innerHTML = label; }
}
$('#typeSend').onclick = () => { const t = $('#typeText').value.trim(); if (!t) return; $('#typeText').value = ''; sendTurn($('#typeSpeaker').value, t); };
$('#typeText').addEventListener('keydown', e => { if (e.key === 'Enter') $('#typeSend').click(); });

// mic: click to start, click again to stop & interpret
let rec = null, recSpeaker = null, chunks = [];
async function toggleRec(speaker, btn) {
  if (rec && rec.state === 'recording') { rec.stop(); return; }
  if (!CFG.aiReady) return toast('Speech needs OPENAI_API_KEY — type the sentence instead (demo mode).', true);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : {}); recSpeaker = speaker; chunks = [];
    const orig = btn.innerHTML;
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = () => { stream.getTracks().forEach(t => t.stop()); btn.classList.remove('rec'); btn.innerHTML = orig; const blob = new Blob(chunks, { type: (rec.mimeType || 'audio/webm').split(';')[0] }); rec = null; if (blob.size > 1500) sendTurn(recSpeaker, blob); else toast('Too short — hold on a bit longer', true); };
    rec.start(); btn.classList.add('rec'); btn.innerHTML = '■ Stop & interpret';
  } catch (e) { toast('Microphone unavailable: ' + e.message, true); }
}
$('#talkStaff').onclick = () => toggleRec('staff', $('#talkStaff'));
$('#talkClient').onclick = () => toggleRec('client', $('#talkClient'));

async function escalate(reason) {
  if (!ACTIVE_CALL || ACTIVE_CALL.mode === 'human' || ACTIVE_CALL.status === 'waiting_human') return;
  try { const c = await api(`/api/calls/${ACTIVE_CALL.id}/escalate`, { body: { reason } }); ACTIVE_CALL = { ...ACTIVE_CALL, ...c, turns: ACTIVE_CALL.turns }; renderLive(); $('#riskBar').classList.add('hidden'); }
  catch (e) { toast(e.message, true); }
}
$('#escalateBtn').onclick = () => escalate('Staff accepted AI recommendation');
$('#manualEscalate').onclick = () => escalate('Requested by staff');
$('#endCall').onclick = async () => {
  try { const c = await api(`/api/calls/${ACTIVE_CALL.id}/end`, { body: {} }); upsertCall(c); closeLive(); toast(c.billable ? `Billed: ${c.minutes.ai} AI + ${c.minutes.human + c.minutes.after} human min → Stripe meters` : 'Nobody spoke — not billed'); }
  catch (e) { toast(e.message, true); }
};
function closeLive() { clearInterval(openCall._t); ACTIVE_CALL = null; $('#liveCard').classList.add('hidden'); $('#newCallCard').classList.remove('hidden'); }

// ---------- billing actions ----------
$('#previewBtn').onclick = async () => {
  $('#preview').innerHTML = '<span class="muted small">Asking Stripe…</span>';
  try {
    const { preview } = await api(`/api/orgs/${ORG_ID}/preview`);
    if (!preview) return ($('#preview').innerHTML = '<span class="muted small">No subscription yet.</span>');
    $('#preview').innerHTML = preview.lines.map(l => `<div class="line"><span>${esc(l.description)}</span><span>${fmt(l.amount)}</span></div>`).join('') +
      `<div class="line"><span>Amount due (after credits)</span><span>${fmt(preview.amount_due)}</span></div><div class="muted small" style="margin-top:4px">Meter events aggregate asynchronously — new minutes can take a few seconds to show.</div>`;
  } catch (e) { $('#preview').innerHTML = `<span class="muted small">${esc(e.message)}</span>`; }
};
$('#seedBtn').onclick = async () => { $('#seedBtn').disabled = true; try { const r = await api(`/api/orgs/${ORG_ID}/seed`, { body: {} }); toast(`Seeded: ${r.seeded.ai} AI, ${r.seeded.human} human, ${r.seeded.after} after-hours min`); } catch (e) { toast(e.message, true); } $('#seedBtn').disabled = false; };
$('#closeBtn').onclick = async () => {
  if (!confirm('Advance the Stripe test clock to the end of this billing period? Stripe will create the invoice, our webhook itemises every call on it, then it finalizes and charges the saved card.')) return;
  $('#closeBtn').disabled = true;
  try { await api(`/api/orgs/${ORG_ID}/close-period`, { body: {} }); toast('Advancing Stripe test clock…'); } catch (e) { toast(e.message, true); }
  setTimeout(() => ($('#closeBtn').disabled = false), 15000);
};
$('#failBtn').onclick = async () => { if (!confirm('Swap the saved card for a Stripe test card that declines? The next invoice will fail.')) return; try { await api(`/api/orgs/${ORG_ID}/fail-card`, { body: {} }); toast('Next invoice will decline'); } catch (e) { toast(e.message, true); } };
$('#refreshInv').onclick = async () => { try { VIEW = await api(`/api/orgs/${ORG_ID}/refresh`, { body: {} }); renderAll(); } catch (e) { toast(e.message, true); } };
const openPortal = async () => { try { const r = await api(`/api/orgs/${ORG_ID}/portal`, { body: {} }); window.open(r.url, '_blank'); } catch (e) { toast(e.message, true); } };
$('#portalBtn').onclick = openPortal; $('#fixCard').onclick = openPortal;
$('#retryPay').onclick = async () => { try { const r = await api(`/api/orgs/${ORG_ID}/retry`, { body: {} }); toast(`Retried ${r.retried} invoice(s)`); } catch (e) { toast(e.message, true); } };
