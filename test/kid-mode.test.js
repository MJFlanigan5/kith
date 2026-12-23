'use strict';
// A kid's login can do what the kid screens do (tick chores, grocery, calendar) and nothing else.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const PORT = 7990 + Math.floor(Math.random() * 9);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-kid-'));
const TEST_CODE = '2468';
let server, admin, kid, adult;

const call = (url, opts = {}) => fetch(BASE + url, opts);
const as = (token, extra = {}) => ({ headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...extra });
const send = (token, url, body, method = 'POST') => call(url, as(token, { method, body: JSON.stringify(body || {}) }));

async function member(name, role) {
  const m = await (await send(admin, '/api/members', { name })).json();
  await send(admin, `/api/members/${m.id}`, { name, family_role: role }, 'PUT');
  await send(admin, `/api/members/${m.id}/pin`, { pin: TEST_CODE }, 'PUT');
  return (await (await send(null, '/api/auth/login', { member_id: m.id, pin: TEST_CODE })).json()).token;
}

before(async () => {
  server = spawn('node', ['server.js'], { env: { ...process.env, PORT, DATA_DIR, ANTHROPIC_API_KEY: '' }, cwd: path.join(__dirname, '..') });
  for (let i = 0; i < 50; i++) { try { await call('/api/auth/setup-status'); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
  admin = (await (await send(null, '/api/auth/setup', { pin: '482915' })).json()).token;
  kid = await member('Kid', 'kid');
  adult = await member('Adult', 'adult');
  assert.ok(kid && adult, 'member logins');
});
after(() => { server.kill(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });

test('kid can use the kid screens', async () => {
  const g = await send(kid, '/api/grocery', { name: 'milk' });
  assert.equal(g.status, 200);
  const { id } = await g.json();
  assert.equal((await send(kid, `/api/grocery/${id}/toggle`, {}, 'PUT')).status, 200);
  assert.equal((await send(kid, '/api/events', { title: 'Practice', date: '2026-12-30' })).status, 200);
  assert.equal((await call('/api/chores', as(kid))).status, 200, 'reads still work');
});

test('kid cannot change other things; adult still can', async () => {
  for (const [url, body] of [['/api/countdowns', { title: 'x', date: '2027-01-01' }], ['/api/wishlist', { name: 'x' }], ['/api/pantry', { name: 'x' }], ['/api/messages', { text: 'x' }]]) {
    const r = await send(kid, url, body);
    assert.equal(r.status, 403, `kid POST ${url}`);
  }
  assert.notEqual((await send(adult, '/api/countdowns', { title: 'x', date: '2027-01-01' })).status, 403, 'adult not blocked');
});
