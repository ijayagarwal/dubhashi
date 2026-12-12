// Tiny JSON-file store. Good enough for a demo; swap for Postgres in production.
const fs = require('fs');
const path = require('path');

const FILE = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'db.json');

let state = { orgs: {}, calls: {}, invoices: {}, feed: {}, processedEvents: {} };
try {
  if (fs.existsSync(FILE)) state = { ...state, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
} catch (e) {
  console.warn('[db] could not read db, starting fresh:', e.message);
}

let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      fs.writeFileSync(FILE + '.tmp', JSON.stringify(state, null, 1));
      fs.renameSync(FILE + '.tmp', FILE);
    } catch (e) { console.error('[db] save failed', e.message); }
  }, 150);
}

function id(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

module.exports = { state, save, id };
