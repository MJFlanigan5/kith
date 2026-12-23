'use strict';
// Boots the real server against a fake HA that lists Amazon parcels the way the Amazon
// integration does, with older rows for the same order saved under earlier barcodes.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Database = require('better-sqlite3');

const PORT = 7900 + Math.floor(Math.random() * 90);
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-ha-'));
const SDR = 'Nooelec RTL-SDR v5 Bundle - NESDR Smart, 3 Antennas';
const url = (o, extra = '') => `https://www.amazon.com/progress-tracker/package?orderId=${o}&_encoding=UTF8${extra}`;
const parcel = (barcode, order, items, u) => ({
  entity_id: `sensor.amazon_parcel_${barcode.replace(/\W/g, '_').toLowerCase()}`, state: 'In transit',
  attributes: { barcode, carrier: 'Amazon', delivered: false, url: u, raw: { order_id: order, items } },
});
const states = [
  { entity_id: 'sensor.amazon_incoming_parcels', state: '2', attributes: { attribution: 'Data provided by Amazon' } },
  parcel('TBA337110379624', '113-4924334-5589036', [SDR], url('113-4924334-5589036', '&shipmentId=NhdZdC0SK')),
  parcel('NHXyh4Yml', '112-3204350-9647408', ['TALOYA Smart Ceiling Light, Black', 'Gap Filler - 310ml (Walnut)'], url('112-3204350-9647408')),
];
const ha = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(states)); });
let server, log = '';

async function boot() {
  server = spawn('node', ['server.js'], { env: { ...process.env, PORT, DATA_DIR, HA_MISSING_MS: '0' }, cwd: path.join(__dirname, '..') });
  server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
  for (let i = 0; i < 50; i++) { try { await fetch(`http://localhost:${PORT}/api/auth/setup-status`); return; } catch { await new Promise(r => setTimeout(r, 200)); } }
  throw new Error('server did not start\n' + log);
}
const stop = () => new Promise(r => { server.once('exit', r); server.kill(); });
after(async () => { if (server && server.exitCode === null && server.signalCode === null) await stop(); ha.closeAllConnections(); ha.close(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });

test('one open row per Amazon order and items; parcels HA dropped close', async () => {
  await new Promise(r => ha.listen(0, r));
  await boot(); await stop();
  const db = new Database(path.join(DATA_DIR, 'kith.db'));
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('ha_url',?),('ha_token','t')").run(`http://127.0.0.1:${ha.address().port}`);
  const add = db.prepare("INSERT INTO packages (carrier,tracking_number,description,expected_date,status,delivered,source_subject,source,track_url) VALUES ('Amazon',?,?,date('now'),'Arriving',0,'','ha',?)");
  const sdr0 = add.run('113-4924334-5589036-0', SDR, url('113-4924334-5589036')).lastInsertRowid;
  const sdr1 = add.run('NhdZdC0SK', SDR, url('113-4924334-5589036', '&shipmentId=NhdZdC0SK')).lastInsertRowid;
  const sdr2 = add.run('TBA337110379624', SDR, url('113-4924334-5589036', '&shipmentId=NhdZdC0SK')).lastInsertRowid;
  const gap = add.run('112-3204350-9647408-0', 'Gap Filler - 310ml (Walnut)', url('112-3204350-9647408')).lastInsertRowid;
  const lamp = add.run('112-3204350-9647408-1', 'TALOYA Smart Ceiling Light, Black', url('112-3204350-9647408')).lastInsertRowid;
  const gone = add.run('113-8397163-7014608-0', 'StarTech SATA adapter', url('113-8397163-7014608')).lastInsertRowid;
  const otherOrder = add.run('114-0000000-0000000-0', SDR, url('114-0000000-0000000')).lastInsertRowid;
  const email = db.prepare("INSERT INTO packages (carrier,tracking_number,description,expected_date,source_subject,source) VALUES ('UPS','1Z1','Tiles','','Shipped','email')").run().lastInsertRowid;
  db.close();

  await boot();
  await new Promise(r => setTimeout(r, 1500)); // startup HA sync
  await stop();
  const db2 = new Database(path.join(DATA_DIR, 'kith.db'), { readonly: true });
  const row = id => db2.prepare('SELECT delivered, status, tracking_number FROM packages WHERE id=?').get(id);
  assert.equal(row(sdr2).delivered, 0, 'the row with the current barcode stays');
  assert.deepEqual([row(sdr0).status, row(sdr1).status], ['Duplicate', 'Duplicate'], 'older barcodes of the same order close');
  const lampGap = [row(gap), row(lamp)];
  assert.equal(lampGap.filter(r => r.delivered === 0).length, 1, 'two item rows merged into the one shipment');
  assert.equal(lampGap.find(r => r.delivered === 0).tracking_number, 'NHXyh4Yml', 'kept row takes the new barcode');
  assert.equal(row(gone).status, 'Assumed delivered', 'parcel HA no longer lists closes');
  assert.equal(row(otherOrder).status, 'Assumed delivered', 'a different order is not merged (closed only because HA dropped it)');
  assert.equal(row(email).delivered, 0, 'email rows for other carriers untouched');
  assert.equal(db2.prepare("SELECT count(*) n FROM packages WHERE delivered=0 AND source='ha'").get().n, 2);
  db2.close();
});
