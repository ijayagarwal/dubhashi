const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = async (path, body) => {
  const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const d = await res.json().catch(() => ({})); if (!res.ok) throw new Error(d.error || res.status); return d;
};
function toast(m, err) { const t = $('#toast'); t.textContent = m; t.className = 'toast' + (err ? ' err' : ''); clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hidden'), 3500); }
$('#iName').value = localStorage.getItem('dubhashi_interp') || $('#iName').value;
$('#iName').onchange = () => localStorage.setItem('dubhashi_interp', $('#iName').value);

let LANGS = {}, CALLS = {}, ACTIVE = localStorage.getItem('dubhashi_active_call');
const drafts = {}; // turnId -> edited text

function ding() { try { const c = new AudioContext(), o = c.createOscillator(), g = c.createGain(); o.frequency.value = 880; o.connect(g); g.connect(c.destination); g.gain.setValueAtTime(.15, c.currentTime); g.gain.exponentialRampToValueAtTime(.001, c.currentTime + .4); o.start(); o.stop(c.currentTime + .4); } catch {} }

(async () => {
  LANGS = (await api('/api/config')).langs;
  const q = await api('/api/interpreter/queue');
  q.calls.forEach(c => (CALLS[c.id] = c));
  render();
  const es = new EventSource('/api/stream?role=interpreter');
  es.addEventListener('call', e => {
    const c = JSON.parse(e.data); const prev = CALLS[c.id];
    CALLS[c.id] = { ...(prev || {}), ...c, turns: c.turns || prev?.turns || [] };
    if (c.status === 'waiting_human' && prev?.status !== 'waiting_human') { ding(); toast(`New request: ${LANGS[c.language]?.name}`); }
    render();
  });
  es.addEventListener('turn', e => {
    const { callId, turn } = JSON.parse(e.data); const c = CALLS[callId]; if (!c) return;
    c.turns = c.turns || []; const i = c.turns.findIndex(t => t.id === turn.id); if (i >= 0) c.turns[i] = turn; else c.turns.push(turn);
    if (callId === ACTIVE) renderActive();
  });
  setInterval(tickWaits, 1000);
  $('#queue').addEventListener('click', e => { const b = e.target.closest('button[data-act]'); if (b) (b.dataset.act === 'accept' ? accept : watch)(b.dataset.id); });
})();

function render() { renderQueue(); renderActive(); }
function renderQueue() {
  const list = Object.values(CALLS).filter(c => c.status === 'waiting_human' || (c.status === 'live' && c.mode === 'ai')).sort((a, b) => (b.status === 'waiting_human') - (a.status === 'waiting_human') || b.startedAt - a.startedAt);
  $('#queue').innerHTML = list.map(c => {
    const L = LANGS[c.language] || {};
    const waiting = c.status === 'waiting_human';
    const w = waiting ? `<span class="wait" data-since="${c.humanRequestedAt}">${Math.floor((Date.now() - c.humanRequestedAt) / 1000)}s</span>` : '';
    return `<div class="queue-item ${waiting ? 'waiting' : ''}"><div style="flex:1"><b>${esc(L.name)} · ${esc(L.native)}</b> — ${esc(c.dept || '')}<div class="muted small">${esc(c.orgName || '')} ${c.ref} · ${waiting ? `⏳ waiting ${w} · ${esc(c.escalationReason || '')}` : 'AI handling (monitoring)'}</div></div>
      ${waiting ? `<button class="saffron small" data-act="accept" data-id="${c.id}">Accept</button>` : `<button class="ghost small" data-act="watch" data-id="${c.id}">Watch</button>`}</div>`;
  }).join('') || '<div class="empty small">No requests right now. AI is covering routine calls.</div>';
}
function tickWaits() { document.querySelectorAll('.wait').forEach(el => (el.textContent = Math.floor((Date.now() - Number(el.dataset.since)) / 1000) + 's')); }
window.accept = async id => {
  try { const c = await api(`/api/calls/${id}/accept`, { name: $('#iName').value }); CALLS[id] = { ...CALLS[id], ...c }; ACTIVE = id; localStorage.setItem('dubhashi_active_call', id); render(); }
  catch (e) { toast(e.message, true); }
};
window.watch = id => { ACTIVE = id; localStorage.setItem('dubhashi_active_call', id); renderActive(); };

function renderActive() {
  const c = CALLS[ACTIVE];
  if (!c) { $('#aMeta').textContent = ''; return; }
  const L = LANGS[c.language] || {};
  $('#aMeta').textContent = `${c.ref} · ${L.name} · ${c.dept || ''} · ${c.status}${c.mode === 'human' ? ' · you are on the call' : ''}`;
  const mine = c.mode === 'human' && c.status === 'live';
  const turns = (c.turns || []).map(t => {
    if (t.speaker === 'interpreter') return `<div class="bubble interpreter"><div class="who">You → ${t.audience}</div><div class="tr">${esc(t.translation)}</div></div>`;
    const who = t.speaker === 'staff' ? `Staff · English → ${L.name}` : `Client · ${L.name} → English`;
    if (t.status === 'pending_review' && mine) {
      return `<div class="bubble ${t.speaker} review" style="max-width:100%"><div class="who">${who} <span class="tag h">AI draft — approve or correct</span> ${t.risk === 'high' ? `<span class="tag r">⚠ ${esc(t.risk_reasons.join(', '))}</span>` : ''}</div>
        <div class="orig">“${esc(t.original)}”</div>
        <textarea rows="2" id="d_${t.id}" oninput="drafts['${t.id}']=this.value">${esc(drafts[t.id] ?? t.translation)}</textarea>
        <div class="back">AI back-translation: ${esc(t.back_translation)}</div>
        <div style="margin-top:6px"><button class="teal small" onclick="approve('${c.id}','${t.id}')">✓ Approve &amp; speak</button></div></div>`;
    }
    return `<div class="bubble ${t.speaker} ${t.risk === 'high' ? 'high' : ''}"><div class="who">${who} ${t.by === 'human' ? '<span class="tag h">✓ certified</span>' : '<span class="tag">AI</span>'}</div><div class="orig">“${esc(t.original)}”</div><div class="tr">${esc(t.translation)}</div></div>`;
  }).join('');
  $('#active').innerHTML = `<div class="transcript" id="itr">${turns || '<div class="empty small">No speech yet.</div>'}</div>
    ${mine ? `<div class="row" style="margin-top:10px"><select id="sayTo" class="shrink" style="width:170px"><option value="client">Say to ${esc(L.name)} speaker</option><option value="staff">Say to staff (English)</option></select><input id="sayText" placeholder="Clarify directly, e.g. ask the patient to repeat"><button class="shrink" onclick="say('${c.id}')">Speak</button></div>` : ''}`;
  const tr = $('#itr'); tr.scrollTop = tr.scrollHeight;
}
window.drafts = drafts;
window.approve = async (cid, tid) => {
  const text = document.getElementById('d_' + tid)?.value;
  try { await api(`/api/calls/${cid}/turns/${tid}/approve`, { text }); delete drafts[tid]; } catch (e) { toast(e.message, true); }
};
window.say = async cid => {
  const text = $('#sayText').value.trim(); if (!text) return;
  try { await api(`/api/calls/${cid}/say`, { text, to: $('#sayTo').value }); $('#sayText').value = ''; } catch (e) { toast(e.message, true); }
};
