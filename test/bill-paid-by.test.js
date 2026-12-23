'use strict';
// A payment email marks the bill paid and records who sent it; marking it by hand says so.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Database = require('better-sqlite3');

const PORT = 7980 + Math.floor(Math.random() * 9);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-paidby-'));
let server, login;

const call = (url, opts = {}) => fetch(BASE + url, opts);
const authed = (extra = {}) => ({ headers: { authorization: `Bearer ${login}`, 'content-type': 'application/json' }, ...extra });

before(async () => {
  server = spawn('node', ['server.js'], { env: { ...process.env, PORT, DATA_DIR, ANTHROPIC_API_KEY: '' }, cwd: path.join(__dirname, '..') });
  for (let i = 0; i < 50; i++) { try { await call('/api/auth/setup-status'); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
  login = (await (await call('/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin: '482915' }) })).json()).token;
});
after(() => { server.kill(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });

test('payment email records its sender; manual pay records by hand', async () => {
  const gas = await (await call('/api/bills', authed({ method: 'POST', body: JSON.stringify({ name: 'Georgia Natural Gas', amount: 60 }) }))).json();
  const water = await (await call('/api/bills', authed({ method: 'POST', body: JSON.stringify({ name: 'City Water', amount: 40 }) }))).json();
  const db = new Database(path.join(DATA_DIR, 'kith.db'));
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('email_webhook_secret', 'test-secret')").run();
  db.close();

  const r = await call('/api/email/inbound', { method: 'POST', headers: { 'content-type': 'application/json', 'x-kith-secret': 'test-secret' },
    body: JSON.stringify({ subject: 'Payment Processed for Georgia Natural Gas', from: 'GNG Billing <billing@gng.example>', body: 'Thank you for your payment.' }) });
  assert.equal(r.status, 200);

  const period = new Date().toISOString().slice(0, 7);
  const m = await call(`/api/bills/${water.id}/pay`, authed({ method: 'POST', body: JSON.stringify({ period }) }));
  assert.equal(m.status, 200);

  const { payments } = await (await call('/api/bills', authed())).json();
  const by = id => payments.find(p => p.bill_id === id)?.paid_by;
  assert.equal(by(gas.id), 'GNG Billing <billing@gng.example>');
  assert.equal(by(water.id), 'by hand');
});
