'use strict';
// Deleting a member who has a voice profile used to fail on the foreign key halfway
// through, leaving their chores and events already unassigned but the member still there.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Database = require('better-sqlite3');

const PORT = 7990 + Math.floor(Math.random() * 9);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-member-'));
let server, login;

const call = (url, opts = {}) => fetch(BASE + url, opts);
const authed = (extra = {}) => ({ headers: { authorization: `Bearer ${login}`, 'content-type': 'application/json' }, ...extra });

before(async () => {
  server = spawn('node', ['server.js'], { env: { ...process.env, PORT, DATA_DIR }, cwd: path.join(__dirname, '..') });
  for (let i = 0; i < 50; i++) { try { await call('/api/auth/setup-status'); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
  login = (await (await call('/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin: '482915' }) })).json()).token;
});
after(() => { server.kill(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });

test('a member with a voice profile can be deleted', async () => {
  const m = await (await call('/api/members', authed({ method: 'POST', body: JSON.stringify({ name: 'Test Kid', color: '#123456' }) }))).json();
  const db = new Database(path.join(DATA_DIR, 'kith.db'));
  db.prepare("INSERT INTO voice_profiles (member_id, embedding_ref) VALUES (?, 'ref')").run(m.id);
  db.close();

  const r = await call(`/api/members/${m.id}`, authed({ method: 'DELETE' }));
  assert.equal(r.status, 200);

  const db2 = new Database(path.join(DATA_DIR, 'kith.db'), { readonly: true });
  assert.equal(db2.prepare('SELECT count(*) n FROM family_members WHERE id=?').get(m.id).n, 0, 'member gone');
  assert.equal(db2.prepare('SELECT count(*) n FROM voice_profiles WHERE member_id=?').get(m.id).n, 0, 'voice profile gone');
  db2.close();
});
