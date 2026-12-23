'use strict';
const express    = require('express');
const path       = require('path');
const fs         = require('fs');
const cron       = require('node-cron');
const webpush    = require('web-push');
const db         = require('./db');
const jwt        = require('jsonwebtoken');
const bcrypt     = require('bcryptjs');
const WebSocket  = require('ws');
const { io: socketIoClient } = require('socket.io-client');

const app  = express();
const PORT = process.env.PORT || 7400;

// ── Crash safety ──────────────────────────────────────────────────────────────
// Express 4 does not forward a rejected promise from an async route handler to
// next(), so an uncaught throw there became an unhandled rejection that killed
// the process. Wrap every route handler so a throw/rejection becomes a 500 via
// the error middleware at the bottom of this file instead.
for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
  const orig = app[m].bind(app);
  app[m] = (route, ...handlers) => {
    if (!handlers.length) return orig(route); // app.get('setting-name') form
    return orig(route, ...handlers.map(h => typeof h !== 'function' ? h : (req, res, next) => {
      try { Promise.resolve(h(req, res, next)).catch(next); } catch (e) { next(e); }
    }));
  };
}
process.on('unhandledRejection', err => console.error('[unhandledRejection]', err));

// Every outbound fetch (HA, Homey, Teslemetry, Flo, ...) gets a deadline unless
// the caller set its own, so a hung upstream can't hang the request forever.
const _fetch = globalThis.fetch;
globalThis.fetch = (url, opts = {}) =>
  _fetch(url, opts.signal ? opts : { ...opts, signal: AbortSignal.timeout(20_000) });

// ── SSE push to all connected browser clients ─────────────────────────────────
const _sseClients = new Set();
function broadcastSSE(event, data) {
  if (!_sseClients.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of _sseClients) {
    try { res.write(payload); } catch { _sseClients.delete(res); }
  }
}

// Static token for media proxy endpoints (img tags can't send auth headers)
const MEDIA_TOKEN = require('crypto').randomBytes(32).toString('hex');

const PHOTOS_DIR = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'photos');
fs.mkdirSync(PHOTOS_DIR, { recursive: true });

// Uploaded photos. The extension of a stored file decides its Content-Type when
// served, so only real image types are ever written (decided from the data: URL's
// MIME, never from the client's filename) and only those extensions are served.
const PHOTO_MIME_EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif' };
const PHOTO_SERVE_EXT = /\.(jpe?g|png|webp|gif|heic|heif)$/i;
function parsePhotoDataUrl(data) {
  const m = /^data:([a-z/+.-]+);base64,/i.exec(typeof data === 'string' ? data : '');
  const ext = m && PHOTO_MIME_EXT[m[1].toLowerCase()];
  return ext ? { ext, buf: Buffer.from(data.slice(m[0].length), 'base64') } : null;
}
// <img> tags can't send an Authorization header, so photos are fetched with a short-lived,
// photo-only token in ?t= (GET /api/photos/token). The login JWT never goes in a URL here,
// and a photo token is useless anywhere else (requireAuth / SSE reject typ 'photo').
app.use('/photos', (req, res, next) => {
  let ok = false;
  try { ok = jwt.verify(String(req.query.t || ''), getJwtSecret()).typ === 'photo'; } catch {}
  if (!ok) return res.status(401).end();
  if (!PHOTO_SERVE_EXT.test(req.path)) return res.status(404).end();
  next();
}, express.static(PHOTOS_DIR, { setHeaders: res => res.set('X-Content-Type-Options', 'nosniff') }));

// Documents are NOT static-mounted (unlike photos) — served only through an
// authenticated route since they may contain sensitive family paperwork.
const DOCS_DIR = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'documents');
fs.mkdirSync(DOCS_DIR, { recursive: true });

app.set('trust proxy', 1); // trust first proxy (nginx/Caddy) so req.ip uses X-Forwarded-For
app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'dist')));

// ── Auth helpers ──────────────────────────────────────────────────────────────

function getJwtSecret() {
  let s = db.prepare('SELECT value FROM settings WHERE key=?').get('jwt_secret')?.value;
  if (!s) {
    s = require('crypto').randomBytes(32).toString('hex');
    db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('jwt_secret', s);
  }
  return s;
}

// Admin tokens carry this version in their `pv` claim; rotating the admin PIN
// bumps it, which invalidates every previously-issued admin token on their
// next request without touching member sessions (jwt_secret is shared across
// both, so revoking it would also log every family member out).
function getAdminPinVersion() {
  const v = db.prepare('SELECT value FROM settings WHERE key=?').get('admin_pin_version')?.value;
  return v ? parseInt(v, 10) : 1;
}

// A login token (not a photo token) that is still current: an admin token
// from before the last admin PIN change, or a member token for a member who
// has since been deleted, no longer counts (2026-11-23 review).
function verifyLogin(token) {
  const user = jwt.verify(token, getJwtSecret());
  if (user.typ === 'photo') throw new Error('photo token is not a login token');
  if (user.role === 'admin' && (user.pv || 1) !== getAdminPinVersion()) throw new Error('old admin token');
  if (user.role === 'member' && !db.prepare('SELECT 1 FROM family_members WHERE id=?').get(user.sub)) throw new Error('member removed');
  return user;
}

function requireAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  try { req.user = verifyLogin(token); }
  catch { return res.status(401).json({ error: 'Invalid or expired token' }); }
  next();
}

function requireAdmin(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  try {
    const user = jwt.verify(token, getJwtSecret());
    if (user.role !== 'admin') return res.status(403).json({ error: 'Admin required' });
    if ((user.pv || 1) !== getAdminPinVersion()) return res.status(401).json({ error: 'Invalid or expired token' });
    req.user = user; next();
  } catch { res.status(401).json({ error: 'Invalid or expired token' }); }
}

// Kid mode, enforced on the server (2026-12-23): the app only shows kids the dashboard,
// chores, grocery and calendar, but their login could still change anything through the
// API. A kid's login may read, and change only what those screens change.
const KID_WRITES = [
  /^\/api\/chores\/\d+\/(done|photo)$/, /^\/api\/rewards\/\d+\/redeem$/,
  /^\/api\/grocery(\/.*)?$/, /^\/api\/events(\/.*)?$/,
  /^\/api\/push\/(subscribe|unsubscribe)$/, /^\/api\/auth\/login$/,
];
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  let user = null;
  try { user = token ? verifyLogin(token) : null; } catch { return next(); } // the route rejects a bad token itself
  if (user?.role !== 'member' || user.family_role !== 'kid') return next();
  if (KID_WRITES.some(re => re.test(req.originalUrl.split('?')[0]))) return next();
  res.status(403).json({ error: 'Not allowed in kid mode' });
});

// Constant-time secret comparison — hash both sides to normalise length
const { timingSafeEqual, createHash } = require('crypto');
function safeCompare(a, b) {
  const ha = createHash('sha256').update(String(a)).digest();
  const hb = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

// Rate limiter for PIN-based auth endpoints (10 attempts/ip/min, sliding window).
// req.ip comes from X-Forwarded-For (trust proxy 1), which anyone reaching port
// 7400 directly can make up, so the machine actually connecting is also capped
// at 50/min (all tunnel visitors share that one). Old entries are pruned so the
// map can't grow without bound (2026-11-23 review).
const _authAttempts = new Map();
function _hit(key, limit, now) {
  const timestamps = (_authAttempts.get(key) || []).filter(t => now - t < 60_000);
  timestamps.push(now);
  _authAttempts.set(key, timestamps);
  return timestamps.length > limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, ts] of _authAttempts) if (!ts.some(t => now - t < 60_000)) _authAttempts.delete(k);
}, 5 * 60_000).unref();
function authRateLimit(req, res, next) {
  const now = Date.now();
  const overIp = _hit('ip:' + (req.ip || 'unknown'), 10, now);
  const overSock = _hit('sock:' + (req.socket.remoteAddress || 'unknown'), Number(process.env.AUTH_SOCKET_LIMIT) || 50, now);
  if (overIp || overSock) return res.status(429).json({ error: 'Too many attempts' });
  next();
}

// ── VAPID setup ───────────────────────────────────────────────────────────────
{
  let pub  = db.prepare('SELECT value FROM settings WHERE key=?').get('vapid_public')?.value;
  let priv = db.prepare('SELECT value FROM settings WHERE key=?').get('vapid_private')?.value;
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    pub  = keys.publicKey;
    priv = keys.privateKey;
    const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
    upd.run('vapid_public',  pub);
    upd.run('vapid_private', priv);
  }
  const vapidContact = process.env.VAPID_CONTACT
    || db.prepare("SELECT value FROM settings WHERE key='forwarding_address'").get()?.value
    || 'mailto:kith@local.home';
  webpush.setVapidDetails(vapidContact.includes('@') && !vapidContact.startsWith('mailto:') ? `mailto:${vapidContact}` : vapidContact, pub, priv);
  app._vapidPublic = pub;
}

// ── ICS parser ────────────────────────────────────────────────────────────────
function parseICS(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const unfolded = [];
  for (const line of lines) {
    if ((line[0] === ' ' || line[0] === '\t') && unfolded.length) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else {
      unfolded.push(line);
    }
  }
  const events = [];
  let inEvent = false, cur = {};
  for (const line of unfolded) {
    if (line === 'BEGIN:VEVENT')      { inEvent = true; cur = {}; }
    else if (line === 'END:VEVENT')   { inEvent = false; if (cur.SUMMARY) events.push(cur); }
    else if (inEvent) {
      const ci = line.indexOf(':');
      if (ci === -1) continue;
      cur[line.slice(0, ci).split(';')[0].trim()] = line.slice(ci + 1).trim();
    }
  }
  return events.map(e => {
    const dtRaw = e.DTSTART || '';
    const isUtc = dtRaw.endsWith('Z');
    const raw = dtRaw.replace(/[^0-9]/g, '');
    let date = '', time = 'All day';
    if (raw.length >= 8) {
      if (raw.length >= 14 && isUtc) {
        // Convert UTC datetime to server-local datetime
        const utcMs = Date.UTC(
          parseInt(raw.slice(0,4)), parseInt(raw.slice(4,6))-1, parseInt(raw.slice(6,8)),
          parseInt(raw.slice(8,10)), parseInt(raw.slice(10,12)), 0
        );
        const local = new Date(utcMs);
        date = localDate(local);
        const h = local.getHours(), m = local.getMinutes();
        const ampm = h >= 12 ? 'PM' : 'AM';
        time = `${h > 12 ? h - 12 : h === 0 ? 12 : h}:${String(m).padStart(2,'0')} ${ampm}`;
      } else {
        date = `${raw.slice(0,4)}-${raw.slice(4,6)}-${raw.slice(6,8)}`;
        if (raw.length >= 14) {
          const h = parseInt(raw.slice(8,10));
          const m = raw.slice(10,12);
          const ampm = h >= 12 ? 'PM' : 'AM';
          time = `${h > 12 ? h - 12 : h === 0 ? 12 : h}:${m} ${ampm}`;
        }
      }
    }
    let recurrence = 'One-time';
    if (e.RRULE) {
      const freq = (e.RRULE.match(/FREQ=(\w+)/) || [])[1];
      const interval = parseInt((e.RRULE.match(/INTERVAL=(\d+)/) || [])[1] || '1');
      if (freq === 'DAILY')   recurrence = interval >= 2 ? `Every ${interval} days` : 'Daily';
      else if (freq === 'WEEKLY')  recurrence = interval >= 2 ? 'Bi-weekly' : 'Weekly';
      else if (freq === 'MONTHLY') recurrence = interval >= 2 ? `Every ${interval} months` : 'Monthly';
      else if (freq === 'YEARLY')  recurrence = 'Annually';
    }
    return { title: e.SUMMARY || 'Untitled', date, time, recurrence, external_id: e.UID || null };
  }).filter(e => e.date);
}

// ── Time normalizer — canonical "H:MM AM/PM" for push matching ────────────────
function normalizeTime(t) {
  if (!t || t === 'All day') return 'All day';
  const s = t.trim();
  const canonical = s.match(/^(\d{1,2}):(\d{2})\s+(AM|PM)$/i);
  if (canonical) return `${parseInt(canonical[1])}:${canonical[2]} ${canonical[3].toUpperCase()}`;
  const h24 = s.match(/^(\d{1,2}):(\d{2})$/);
  if (h24) { let h=parseInt(h24[1]),m=h24[2],ap=h>=12?'PM':'AM'; if(h>12)h-=12; if(h===0)h=12; return `${h}:${m} ${ap}`; }
  const nospace = s.match(/^(\d{1,2}):(\d{2})(am|pm)$/i);
  if (nospace) return `${parseInt(nospace[1])}:${nospace[2]} ${nospace[3].toUpperCase()}`;
  const compact = s.match(/^(\d{1,2})(am|pm)$/i);
  if (compact) return `${parseInt(compact[1])}:00 ${compact[2].toUpperCase()}`;
  return s;
}

// ── Recurring event occurrence generator ──────────────────────────────────────
// Shared by POST and PUT /api/events so both paths generate occurrences the
// same way. No renewal job re-tops these up once generated (there isn't one
// in this codebase), so the windows below are picked to effectively never
// run out in practice rather than being a "true" recurrence — if this ever
// needs to be genuinely infinite, a periodic top-up job is the real fix.
function generateOccurrences(ins, ev, seriesId) {
  const { title, date, time, end_time, duration, calendar, color, notes, member_id, recurring_rule } = ev;
  const rule = recurring_rule || '';
  if (!rule || rule === 'Does not repeat') return;
  const isLeapYear = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const cur = new Date(date + 'T12:00:00');
  const origDay = cur.getDate();
  const origMonth = cur.getMonth(); // 0-indexed
  const origYear = cur.getFullYear();
  let annualN = 0;
  const limit = rule === 'Annually'
    ? new Date(new Date(date + 'T12:00:00').setFullYear(origYear + 50))
    : new Date(cur.getTime() + 3 * 365 * 86400000);
  while (true) {
    if (rule === 'Daily')          cur.setDate(cur.getDate() + 1);
    else if (rule === 'Weekly')    cur.setDate(cur.getDate() + 7);
    else if (rule === 'Bi-weekly') cur.setDate(cur.getDate() + 14);
    else if (rule === 'Monthly')   { cur.setDate(1); cur.setMonth(cur.getMonth() + 1); cur.setDate(Math.min(origDay, new Date(cur.getFullYear(), cur.getMonth()+1, 0).getDate())); }
    else if (rule === 'Annually') {
      // Recompute from the origin month/day every time, not
      // cur.setFullYear(cur.getFullYear() + 1) — that mutation-based
      // approach permanently drifts a Feb 29 event to March 1 starting
      // the very first non-leap year and never returns, even in a later
      // real leap year (confirmed: walking 2024-02-29 forward 4 years
      // this way lands on 2028-03-01, not 2028-02-29). Same safe pattern
      // the member-birthday generator already uses (see /api/members/:id).
      annualN++;
      const y = origYear + annualN;
      const effectiveDay = (origMonth === 1 && origDay === 29 && !isLeapYear(y)) ? 28 : origDay;
      cur.setTime(new Date(y, origMonth, effectiveDay, 12).getTime());
    }
    else if (rule === 'Weekdays') {
      cur.setDate(cur.getDate() + 1);
      while (cur.getDay() === 0 || cur.getDay() === 6) cur.setDate(cur.getDate() + 1);
    } else break;
    if (cur > limit) break;
    ins.run(title.trim(), localDate(cur), normalizeTime(time)||'All day', end_time||'', duration||'1h', calendar||'kith', color, notes||'', member_id||null, recurring_rule||'', 'manual', seriesId);
  }
}

// ── ICS sync helper ───────────────────────────────────────────────────────────
async function syncICSSource(source) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let text;
  try {
    text = await fetch(source.url, { signal: controller.signal }).then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    });
  } finally {
    clearTimeout(timer);
  }
  const events = parseICS(text);
  if (!events.length) return 0; // don't wipe calendar on empty/error response
  const cal = `ics:${source.name}`;
  const ins = db.prepare('INSERT INTO events (title,date,time,calendar,color,source,external_id) VALUES (?,?,?,?,?,?,?)');
  db.transaction(() => {
    db.prepare('DELETE FROM events WHERE source=?').run(`ics-${source.id}`);
    for (const ev of events) ins.run(ev.title, ev.date, ev.time, cal, source.color, `ics-${source.id}`, ev.external_id);
  })();
  db.prepare("UPDATE ics_sources SET last_synced=datetime('now') WHERE id=?").run(source.id);
  return events.length;
}

// ── Timezone (configurable in Settings, falls back to container TZ) ───────────
function getTimezone() {
  return db.prepare("SELECT value FROM settings WHERE key='timezone'").get()?.value || process.env.TZ || 'America/New_York';
}

// Wall-clock time in the household timezone -> UTC Date, independent of the
// host's own TZ (the LXC install doesn't set one, so the host is usually UTC).
function _tzOffsetMs(ts, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ts;
}
function zonedToUtc(dateStr, h, min, tz = getTimezone()) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, min);
  let utc = guess - _tzOffsetMs(guess, tz);
  utc = guess - _tzOffsetMs(utc, tz); // second pass settles DST boundaries
  return new Date(utc);
}

// ── Local date helper (formats in the household's configured timezone,
// regardless of what timezone the host/container is actually running in) ──────
const _dateFmtCache = new Map();
function localDate(d = new Date()) {
  const tz = getTimezone();
  let fmt = _dateFmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    _dateFmtCache.set(tz, fmt);
  }
  return fmt.format(d); // en-CA gives YYYY-MM-DD directly
}

// Hour/minute and weekday of an instant, in the household's configured timezone
// (use instead of Date#getHours/getMinutes/getDay when comparing "now" against
// a user-facing schedule like a reminder time or day-of-week meal lookup).
function localHM(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: getTimezone(), hour12: false, hour: '2-digit', minute: '2-digit' }).formatToParts(d);
  const get = t => parts.find(p => p.type === t)?.value;
  return { hour: Number(get('hour')), minute: Number(get('minute')) };
}
function localWeekday(d = new Date(), style = 'long') {
  return new Intl.DateTimeFormat('en-US', { timeZone: getTimezone(), weekday: style }).format(d);
}

// ── Chore status helper ───────────────────────────────────────────────────────
const _updateChoreStatusesTx = db.transaction(() => {
  const today = localDate();
  db.prepare("UPDATE chores SET done=0 WHERE done=1 AND recurrence != 'One-time'").run();
  db.prepare("UPDATE chores SET streak=0 WHERE next_due < ? AND done=0 AND streak > 0 AND recurrence != 'One-time'").run(today);
  db.prepare("UPDATE chores SET status='overdue'  WHERE next_due < ? AND done=0").run(today);
  db.prepare("UPDATE chores SET status='due'      WHERE next_due = ? AND done=0").run(today);
  db.prepare("UPDATE chores SET status='upcoming' WHERE next_due > ? AND done=0").run(today);
});
function updateChoreStatuses() { _updateChoreStatusesTx(); }
updateChoreStatuses();

// Date math on calendar days at UTC noon, so the host clock's timezone (Docker
// sets TZ, the LXC installer doesn't) can never shift a due date by a day.
function addMonths(d) {
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
}

const WEEKLY_DAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function computeNextDue(recurrence, fromDate) {
  // Use fromDate (chore's current next_due) as base so missed chores
  // advance from their scheduled date rather than from now.
  const d = new Date((fromDate || localDate()) + 'T12:00:00Z');
  const step = n => d.setUTCDate(d.getUTCDate() + n);
  // "Every 3 months", "Every 4 months (Sat)", "Every 10 days", "Twice a year",
  // "Quarterly": chores made through the API (calendar import, MCP) use these,
  // and they used to fall through to +7 days (2026-11-23).
  const every = /^Every (\d+) (day|week|month|year)s?\b/i.exec(recurrence);
  const months = every && /month/i.test(every[2]) ? +every[1] : /^Twice a year/i.test(recurrence) ? 6 : /^Quarterly/i.test(recurrence) ? 3 : 0;
  if (every || months) {
    if (months) for (let i = 0; i < months; i++) addMonths(d);
    else if (/year/i.test(every[2])) d.setUTCFullYear(d.getUTCFullYear() + +every[1]);
    else step(+every[1] * (/week/i.test(every[2]) ? 7 : 1));
    const wd = /\(([A-Za-z]{3})\)/.exec(recurrence);
    const target = wd ? WEEKLY_DAY_INDEX[wd[1]] : undefined;
    if (target !== undefined) while (d.getUTCDay() !== target) step(1);
    return d.toISOString().slice(0, 10);
  }
  if (recurrence.startsWith('Daily'))       step(1);
  else if (recurrence.startsWith('Bi-w'))   step(14);
  else if (recurrence.startsWith('Month'))  addMonths(d);
  else if (recurrence.startsWith('Annual')) d.setUTCFullYear(d.getUTCFullYear() + 1);
  else if (recurrence.startsWith('Weekday')) {
    step(1);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) step(1);
  } else if (recurrence === 'One-time') return '9999-12-31';
  else {
    // Weekly — advance to the next occurrence of the chore's intended weekday
    // (e.g. "Weekly (Sat)"), self-correcting if a prior completion drifted
    // the schedule onto the wrong day instead of blindly adding 7 days.
    const m = recurrence.match(/Weekly \(([A-Za-z]{3})\)/);
    const targetDay = m ? WEEKLY_DAY_INDEX[m[1]] : undefined;
    if (targetDay !== undefined) {
      step(1);
      while (d.getUTCDay() !== targetDay) step(1);
    } else {
      step(7);
    }
  }
  return d.toISOString().slice(0, 10);
}

// ── Push helper ───────────────────────────────────────────────────────────────
async function sendPushToAll(payload) {
  const subs = db.prepare('SELECT * FROM push_subscriptions').all();
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload)
      );
    } catch (e) {
      if (e.statusCode === 410 || e.statusCode === 404) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(sub.endpoint);
      }
    }
  }
}

async function notifyHaMobile(message, title = 'Kith') {
  try {
    const haUrl = (gs('ha_url') || '').replace(/\/$/, '');
    const haToken = gs('ha_token') || '';
    if (!haUrl || !haToken) return;
    await fetch(`${haUrl}/api/services/notify/mobile_app_iphone`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${haToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, message }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (e) {
    console.error('notifyHaMobile failed:', e.message);
  }
}

// ── Weather ───────────────────────────────────────────────────────────────────
let _weatherCache = null;
let _weatherCacheAt = 0;
const WEATHER_TTL = 30 * 60 * 1000;

function wmoInfo(code) {
  if (code === 0)       return ['☀️',  'Clear'];
  if (code <= 2)        return ['⛅',  'Partly Cloudy'];
  if (code === 3)       return ['☁️',  'Overcast'];
  if (code <= 48)      return ['🌫️', 'Fog'];
  if (code <= 55)      return ['🌦️', 'Drizzle'];
  if (code <= 65)      return ['🌧️', 'Rain'];
  if (code <= 77)      return ['🌨️', 'Snow'];
  if (code <= 82)      return ['🌦️', 'Showers'];
  if (code <= 99)      return ['⛈️',  'Thunderstorm'];
  return ['🌡️', '--'];
}

app.get('/api/weather/geocode', requireAuth, async (req, res) => {
  const { city } = req.query;
  if (!city) return res.status(400).json({ error: 'city required' });
  try {
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`;
    const data = await fetch(url, { signal: AbortSignal.timeout(8000) }).then(r => r.json());
    const r = (data.results || [])[0];
    if (!r) return res.status(404).json({ error: 'City not found' });
    res.json({
      name: [r.name, r.admin1, r.country].filter(Boolean).join(', '),
      lat: r.latitude,
      lon: r.longitude,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/weather', requireAuth, async (req, res) => {
  if (_weatherCache && Date.now() - _weatherCacheAt < WEATHER_TTL) {
    return res.json(_weatherCache);
  }
  const getSetting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const lat  = getSetting('weather_lat')      || '33.749';
  const lon  = getSetting('weather_lon')      || '-84.388';
  const unit = getSetting('temperature_unit') || 'F';
  const omUnit = unit === 'C' ? 'celsius' : 'fahrenheit';
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,weather_code` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min` +
      `&temperature_unit=${omUnit}&timezone=auto&forecast_days=5`;
    const data = await fetch(url, { signal: AbortSignal.timeout(8000) }).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
    const [icon, condition] = wmoInfo(data.current.weather_code);
    const DAYS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    const todayISO = localDate();
    const forecast = data.daily.time.map((date, i) => ({
      day: date === todayISO ? 'Today' : DAYS[new Date(date + 'T12:00:00').getDay()],
      icon: wmoInfo(data.daily.weather_code[i])[0],
      hi: Math.round(data.daily.temperature_2m_max[i]),
      lo: Math.round(data.daily.temperature_2m_min[i]),
    }));
    _weatherCache = {
      temp: Math.round(data.current.temperature_2m),
      hi: forecast[0].hi,
      lo: forecast[0].lo,
      condition,
      icon,
      unit,
      forecast,
    };
    _weatherCacheAt = Date.now();
    res.json(_weatherCache);
  } catch (e) {
    if (_weatherCache) return res.json(_weatherCache); // serve stale on error
    res.status(503).json({ error: e.message });
  }
});

app.get('/api/uptime', requireAuth, (req, res) => res.json({ seconds: Math.floor(process.uptime()) }));

// ── Routes: Auth ──────────────────────────────────────────────────────────────

app.get('/api/auth/setup-status', (req, res) => {
  const hash = db.prepare('SELECT value FROM settings WHERE key=?').get('admin_pin_hash')?.value;
  res.json({ configured: !!(hash && hash.length > 0) });
});

const _setupAttempts = new Map();
app.post('/api/auth/setup', async (req, res) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const window = 60_000;
  const timestamps = (_setupAttempts.get(ip) || []).filter(t => now - t < window);
  timestamps.push(now);
  _setupAttempts.set(ip, timestamps);
  if (timestamps.length > 5) return res.status(429).json({ error: 'Too many attempts' });
  const existing = db.prepare('SELECT value FROM settings WHERE key=?').get('admin_pin_hash')?.value;
  if (existing) return res.status(403).json({ error: 'Admin already configured' });
  const { pin } = req.body;
  if (!String(pin || '').match(/^\d{6,8}$/)) return res.status(400).json({ error: 'Admin PIN must be 6–8 digits' });
  const hash = await bcrypt.hash(String(pin), 10);
  db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('admin_pin_hash', hash);
  const token = jwt.sign({ sub: 'admin', role: 'admin', pv: getAdminPinVersion() }, getJwtSecret(), { expiresIn: '30d' });
  res.json({ token });
});

// ── Per-account PIN lockout ───────────────────────────────────────────────────
// The per-IP limiter above doesn't stop a slow or multi-IP guesser, so each
// account also locks itself: 5 wrong PINs within 15 min -> locked 5 min, doubling
// with each further lock (1h cap); a correct PIN clears everything; state older
// than 24h is forgotten. Attempts are counted BEFORE the (async) bcrypt compare so
// a burst of parallel guesses can't all slip through before the first failure lands.
const LOCK_MAX_FAILS = 5, LOCK_BASE_MS = 5 * 60_000, LOCK_CAP_MS = 60 * 60_000;
const LOCK_FAIL_WINDOW_MS = 15 * 60_000, LOCK_FORGET_MS = 24 * 60 * 60_000;

function _lockRow(key, now) {
  const r = db.prepare('SELECT * FROM login_failures WHERE key=?').get(key)
    || { key, fails: 0, strikes: 0, locked_until: 0, updated_at: 0 };
  if (r.updated_at && now - r.updated_at > LOCK_FORGET_MS) return { key, fails: 0, strikes: 0, locked_until: 0, updated_at: 0 };
  if (r.fails && r.locked_until <= now && now - r.updated_at > LOCK_FAIL_WINDOW_MS) r.fails = 0;
  return r;
}
function _lockSave(r) {
  db.prepare('INSERT OR REPLACE INTO login_failures (key,fails,strikes,locked_until,updated_at) VALUES (?,?,?,?,?)')
    .run(r.key, r.fails, r.strikes, r.locked_until, r.updated_at);
}
// Call before checking a PIN. Returns { retryAfterSec } if the attempt must be refused,
// otherwise counts the attempt and returns null.
function loginGate(key) {
  const now = Date.now();
  const r = _lockRow(key, now);
  if (r.locked_until > now) return { retryAfterSec: Math.ceil((r.locked_until - now) / 1000) };
  if (r.fails >= LOCK_MAX_FAILS) return { retryAfterSec: 5 }; // earlier guesses still being checked
  r.fails += 1; r.updated_at = now; _lockSave(r);
  return null;
}
// Call after a wrong PIN. Returns { retryAfterSec } if this failure locked the account.
function loginFailed(key, label) {
  const now = Date.now();
  const r = _lockRow(key, now);
  if (r.fails < LOCK_MAX_FAILS) return null;
  r.strikes += 1; r.fails = 0; r.updated_at = now;
  const ms = Math.min(LOCK_BASE_MS * 2 ** (r.strikes - 1), LOCK_CAP_MS);
  r.locked_until = now + ms; _lockSave(r);
  const msg = `${label} PIN locked for ${Math.round(ms / 60_000)} min after ${LOCK_MAX_FAILS} wrong attempts`;
  console.warn(`[auth] ${msg}`);
  sendPushToAll({ title: 'Kith security', body: msg, tag: 'pin-lock' }).catch(() => {});
  notifyHaMobile(msg, 'Kith security');
  return { retryAfterSec: Math.ceil(ms / 1000) };
}
const loginClear = key => db.prepare('DELETE FROM login_failures WHERE key=?').run(key);
function lockedResponse(res, retryAfterSec) {
  const mins = Math.ceil(retryAfterSec / 60);
  res.set('Retry-After', String(retryAfterSec));
  return res.status(429).json({ error: retryAfterSec < 60
    ? 'Too many wrong PINs — try again in a few seconds'
    : `Too many wrong PINs — locked for ${mins} more minute${mins === 1 ? '' : 's'}` });
}

app.post('/api/auth/login', authRateLimit, async (req, res) => {
  const { member_id, pin } = req.body;
  const member = db.prepare('SELECT * FROM family_members WHERE id=?').get(Number(member_id));
  if (!member) return res.status(401).json({ error: 'Member not found' });
  if (!member.pin_hash) return res.status(401).json({ error: 'PIN not set for this member' });
  const lockKey = `member:${member.id}`;
  const gated = loginGate(lockKey);
  if (gated) return lockedResponse(res, gated.retryAfterSec);
  if (!await bcrypt.compare(String(pin || ''), member.pin_hash)) {
    const locked = loginFailed(lockKey, member.name);
    return locked ? lockedResponse(res, locked.retryAfterSec) : res.status(401).json({ error: 'Wrong PIN' });
  }
  loginClear(lockKey);
  const family_role = member.family_role || 'adult';
  const token = jwt.sign({ sub: member.id, name: member.name, role: 'member', family_role }, getJwtSecret(), { expiresIn: '30d' });
  res.json({ token, member: { id: member.id, name: member.name, color: member.color, initials: member.initials, family_role } });
});

app.post('/api/auth/admin', authRateLimit, async (req, res) => {
  const hash = db.prepare('SELECT value FROM settings WHERE key=?').get('admin_pin_hash')?.value;
  if (!hash) return res.status(401).json({ error: 'Admin not configured' });
  const gated = loginGate('admin');
  if (gated) return lockedResponse(res, gated.retryAfterSec);
  if (!await bcrypt.compare(String(req.body.pin || ''), hash)) {
    const locked = loginFailed('admin', 'Admin');
    return locked ? lockedResponse(res, locked.retryAfterSec) : res.status(401).json({ error: 'Wrong PIN' });
  }
  loginClear('admin');
  const token = jwt.sign({ sub: 'admin', role: 'admin', pv: getAdminPinVersion() }, getJwtSecret(), { expiresIn: '30d' });
  res.json({ token });
});

app.put('/api/auth/admin/pin', requireAdmin, async (req, res) => {
  const { pin } = req.body;
  if (!String(pin || '').match(/^\d{6,8}$/)) return res.status(400).json({ error: 'Admin PIN must be 6–8 digits' });
  db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('admin_pin_hash', await bcrypt.hash(String(pin), 10));
  // Bump the version so every admin token issued before this PIN change is
  // rejected on its next request — otherwise a stolen/old admin token would
  // stay valid for its full 30-day life even after the PIN was rotated.
  db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('admin_pin_version', String(getAdminPinVersion() + 1));
  loginClear('admin');
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => res.json(req.user));

// ── Routes: Events ────────────────────────────────────────────────────────────
app.get('/api/events', requireAuth, (req, res) => {
  const events = db.prepare('SELECT * FROM events ORDER BY date, time').all();
  const pkgs = db.prepare("SELECT * FROM packages WHERE delivered=0 AND expected_date != '' ORDER BY expected_date").all();
  const pkgEvents = pkgs.map(p => ({
    id: `pkg_${p.id}`,
    title: `Delivery: ${p.description || p.carrier || 'Package'}`,
    date: p.expected_date,
    time: 'All day',
    end_time: '',
    duration: '1h',
    calendar: 'packages',
    color: '#A0522D',
    notes: p.tracking_number ? `${p.carrier} ${p.tracking_number}`.trim() : '',
    source: 'package',
    member_id: null,
    recurring_rule: '',
  }));
  // Year/month for the 3-month bill preview window, taken from the household's
  // configured timezone (localDate()) rather than the server OS timezone's raw
  // new Date() getters — those could put this window a month off right around
  // a month boundary if Settings > Timezone differs from the deployment host's TZ.
  const [tYear, tMonthNum] = localDate().split('-').map(Number);
  const tMonth0 = tMonthNum - 1; // 0-indexed, to match Date constructor's month slot
  const pad = n => String(n).padStart(2,'0');
  const billRows = db.prepare('SELECT * FROM bills WHERE active=1').all();
  const paidBillSet = new Set(
    db.prepare('SELECT bill_id, period FROM bill_payments').all().map(p => `${p.bill_id}_${p.period}`)
  );
  const billEvents = [];
  for (const b of billRows) {
    if (b.recurrence === 'monthly') {
      for (let m = 0; m < 3; m++) {
        const daysInMo = new Date(tYear, tMonth0 + m + 1, 0).getDate();
        const d = new Date(tYear, tMonth0 + m, Math.min(b.due_day || 1, daysInMo));
        const ds = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
        const period = `${d.getFullYear()}-${pad(d.getMonth()+1)}`;
        if (paidBillSet.has(`${b.id}_${period}`)) continue;
        billEvents.push({ id:`bill_${b.id}_${ds}`, title:b.name, date:ds, time:'All day', end_time:'', duration:'1h', calendar:'bills', color:b.color||'#3B82F6', notes:b.amount>0?`$${Number(b.amount).toFixed(2)}`:'', source:'bill', member_id:null, recurring_rule:'' });
      }
    } else if (b.due_date) {
      const dueMs = new Date(b.due_date + 'T00:00:00').getTime();
      if (dueMs >= new Date(tYear, tMonth0, 1).getTime()) {
        const period = b.recurrence === 'annual' ? String(tYear) : b.due_date;
        if (paidBillSet.has(`${b.id}_${period}`)) continue;
        billEvents.push({ id:`bill_${b.id}_${b.due_date}`, title:b.name, date:b.due_date, time:'All day', end_time:'', duration:'1h', calendar:'bills', color:b.color||'#3B82F6', notes:b.amount>0?`$${Number(b.amount).toFixed(2)}`:'', source:'bill', member_id:null, recurring_rule:'' });
      }
    }
  }
  const vehicleSvcs = db.prepare(`
    SELECT vs.*, v.name as vehicle_name, v.color as vehicle_color
    FROM vehicle_services vs JOIN vehicles v ON vs.vehicle_id=v.id
    WHERE vs.next_due_date != ''
  `).all();
  const vehicleEvents = vehicleSvcs.map(s => ({
    id: `vehicle_${s.id}`,
    title: `${s.name} — ${s.vehicle_name}`,
    date: s.next_due_date,
    time: 'All day', end_time: '', duration: '1h',
    calendar: 'vehicles', color: s.vehicle_color || '#3B82F6',
    notes: s.last_done_miles > 0 ? `Last done at ${Number(s.last_done_miles).toLocaleString()} mi` : '',
    source: 'vehicle', member_id: null, recurring_rule: '',
  }));
  res.json([...events, ...pkgEvents, ...billEvents, ...vehicleEvents]);
});

app.post('/api/events', requireAuth, (req, res) => {
  const { title, date, time, end_time, duration, calendar, color, notes, member_id, recurring_rule } = req.body;
  if (!title?.trim() || !date) return res.status(400).json({ error: 'title and date are required' });
  const calColors = { personal:'#007AFF', work:'#5856D6', family:'#32ADE6', kith:'#34C759' };
  const col = color || calColors[calendar] || '#34C759';
  const r = db.prepare(
    'INSERT INTO events (title,date,time,end_time,duration,calendar,color,notes,member_id,recurring_rule,ics_uid) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
  ).run(title.trim(), date, normalizeTime(time)||'All day', end_time||'', duration||'1h', calendar||'kith', col, notes||'', member_id||null, recurring_rule||'', require('crypto').randomUUID());
  const seriesId = r.lastInsertRowid;

  // Generate recurring occurrences
  const ins2 = db.prepare('INSERT INTO events (title,date,time,end_time,duration,calendar,color,notes,member_id,recurring_rule,source,external_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  generateOccurrences(ins2, { title, date, time, end_time, duration, calendar, color: col, notes, member_id, recurring_rule }, seriesId);

  res.json({ id: seriesId, title: title.trim(), date, time: time||'All day', end_time: end_time||'', calendar: calendar||'kith', color: col, member_id: member_id||null, recurring_rule: recurring_rule||'' });
});

app.put('/api/events/:id', requireAuth, (req, res) => {
  const existing = db.prepare('SELECT * FROM events WHERE id=?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const { title, date, time, end_time, duration, calendar, color, notes, member_id, recurring_rule } = req.body;
  const calColors = { personal:'#007AFF', work:'#5856D6', family:'#32ADE6', kith:'#34C759' };
  const col = color || calColors[calendar] || existing.color;
  const merged = {
    title: title?.trim() || existing.title,
    date: date || existing.date,
    time: time !== undefined ? (normalizeTime(time) || 'All day') : existing.time,
    end_time: end_time !== undefined ? end_time : existing.end_time,
    duration: duration || existing.duration,
    calendar: calendar || existing.calendar,
    color: col,
    notes: notes !== undefined ? notes : existing.notes,
    member_id: member_id !== undefined ? (member_id || null) : existing.member_id,
    recurring_rule: recurring_rule !== undefined ? recurring_rule : existing.recurring_rule,
  };
  db.prepare('UPDATE events SET title=?,date=?,time=?,end_time=?,duration=?,calendar=?,color=?,notes=?,member_id=?,recurring_rule=? WHERE id=?')
    .run(merged.title, merged.date, merged.time, merged.end_time, merged.duration, merged.calendar, merged.color, merged.notes, merged.member_id, merged.recurring_rule, existing.id);

  // Regenerate occurrences on root events only (external_id null/empty) —
  // covers a rule being added, changed, or removed, plus date/time edits
  // cascading to the series. Real bug fixed 2026-08-08: this update used to
  // touch only the single row, so setting Repeat on an existing one-time
  // event silently never actually generated any recurring occurrences.
  // Not attempted on a child occurrence row — editing one occurrence's rule
  // isn't the right layer to rewrite the whole series from (matches how
  // DELETE's scope=one/future/all already treats children vs. root
  // differently, rather than introducing a new convention here).
  if (!existing.external_id) {
    db.prepare('DELETE FROM events WHERE external_id=?').run(String(existing.id));
    const ins2 = db.prepare('INSERT INTO events (title,date,time,end_time,duration,calendar,color,notes,member_id,recurring_rule,source,external_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    generateOccurrences(ins2, merged, existing.id);
  }

  res.json(db.prepare('SELECT * FROM events WHERE id=?').get(existing.id));
});

app.delete('/api/events/:id', requireAuth, (req, res) => {
  const ev = db.prepare('SELECT * FROM events WHERE id=?').get(Number(req.params.id));
  if (!ev) return res.status(404).json({ ok: true });
  const scope = req.query.scope || 'one';
  if (scope === 'one' || !ev.recurring_rule) {
    db.prepare('DELETE FROM events WHERE id=?').run(ev.id);
  } else {
    // Find the series root: it's the event with no external_id (external_id IS NULL or '')
    // for internally-created series, or the first event whose id matches external_id of children.
    // Use row IDs only to avoid mixing ICS UIDs with row IDs.
    const rootEvent = (!ev.external_id || ev.external_id === '')
      ? ev
      : db.prepare('SELECT * FROM events WHERE id=?').get(Number(ev.external_id)) || ev;
    const rootId = rootEvent.id;
    if (scope === 'all') {
      db.prepare('DELETE FROM events WHERE id=? OR external_id=?').run(rootId, String(rootId));
    } else if (scope === 'future') {
      db.prepare('DELETE FROM events WHERE external_id=? AND date>=?').run(String(rootId), ev.date);
      if (ev.id === rootId) db.prepare('DELETE FROM events WHERE id=?').run(rootId);
    }
  }
  res.json({ ok: true });
});

// ── Routes: Chores ────────────────────────────────────────────────────────────
app.get('/api/chores', requireAuth, (req, res) => {
  updateChoreStatuses();
  res.json(db.prepare(`
    SELECT c.*, fm.name as member_name, fm.color as member_color, fm.initials as member_initials
    FROM chores c LEFT JOIN family_members fm ON fm.id = c.member_id
    ORDER BY CASE c.status WHEN 'overdue' THEN 0 WHEN 'due' THEN 1 ELSE 2 END, c.created_at
  `).all());
});

app.get('/api/chores/leaderboard', requireAuth, (req, res) => {
  // Compute "today" and the week's Sunday entirely from the household's configured
  // timezone (localDate()), not the server OS timezone new Date()/getDay() used to
  // use — those disagree whenever Settings > Timezone differs from the deployment
  // host's TZ, which could put a chore into the wrong week near the boundary.
  // NOTE: chore_completions.completed_at is still a SQLite CURRENT_TIMESTAMP (UTC),
  // so date(cc.completed_at) below compares UTC calendar dates against this local
  // weekStart — a completion late at night local time can still land on the wrong
  // side of the UTC date boundary. Leaving that as a known follow-up; fixing it
  // needs completed_at itself stored/compared in local time, not just this cutoff.
  const todayStr = localDate();
  const dow = new Date(todayStr + 'T00:00:00Z').getUTCDay();
  const weekStart = new Date(todayStr + 'T00:00:00Z');
  weekStart.setUTCDate(weekStart.getUTCDate() - dow);
  const weekStartStr = weekStart.toISOString().slice(0, 10);
  const rows = db.prepare(`
    SELECT cc.member_id, cc.member_name, SUM(cc.points) as points, fm.color, fm.initials
    FROM chore_completions cc
    LEFT JOIN family_members fm ON fm.id = cc.member_id
    WHERE date(cc.completed_at) >= date(?)
    GROUP BY cc.member_id ORDER BY points DESC
  `).all(weekStartStr);
  res.json(rows);
});

app.post('/api/chores', requireAdmin, (req, res) => {
  const { name, recurrence, start, points, outdoor=0, goal_id=null, goal_amount=1, member_id=null } = req.body;
  if (!name?.trim() || !recurrence?.trim()) return res.status(400).json({ error: 'name and recurrence are required' });
  const today = localDate();
  const nextDue = start || today;
  const status = nextDue <= today ? 'due' : 'upcoming';
  const r = db.prepare(
    'INSERT INTO chores (name,recurrence,next_due,status,points,outdoor,goal_id,goal_amount,member_id) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(decodeXmlEntities(name.trim()), recurrence.trim(), nextDue, status, Number(points)||1, outdoor?1:0, goal_id||null, Number(goal_amount)||1, member_id||null);
  res.json(db.prepare(`
    SELECT c.*, fm.name as member_name, fm.color as member_color, fm.initials as member_initials
    FROM chores c LEFT JOIN family_members fm ON fm.id = c.member_id WHERE c.id=?
  `).get(r.lastInsertRowid));
});

app.put('/api/chores/:id', requireAdmin, (req, res) => {
  const c = db.prepare('SELECT * FROM chores WHERE id=?').get(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  const { name, recurrence, next_due, points, outdoor, goal_id, goal_amount, member_id } = req.body;
  const today = localDate();
  const nd = next_due || c.next_due;
  const status = nd < today ? 'overdue' : nd === today ? 'due' : 'upcoming';
  db.prepare('UPDATE chores SET name=?,recurrence=?,next_due=?,status=?,points=?,outdoor=?,goal_id=?,goal_amount=?,member_id=? WHERE id=?')
    .run(
      name ? decodeXmlEntities(name) : c.name, recurrence || c.recurrence, nd, status,
      points != null ? Number(points) : (c.points||1),
      outdoor != null ? (outdoor?1:0) : (c.outdoor||0),
      goal_id !== undefined ? (goal_id||null) : c.goal_id,
      goal_amount != null ? Number(goal_amount) : (c.goal_amount||1),
      member_id !== undefined ? (member_id||null) : c.member_id,
      c.id
    );
  res.json(db.prepare(`
    SELECT c.*, fm.name as member_name, fm.color as member_color, fm.initials as member_initials
    FROM chores c LEFT JOIN family_members fm ON fm.id = c.member_id WHERE c.id=?
  `).get(c.id));
});

app.put('/api/chores/:id/done', requireAuth, (req, res) => {
  const c = db.prepare('SELECT * FROM chores WHERE id=?').get(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  const isRecurring = c.recurrence && c.recurrence !== 'One-time';
  // For recurring chores: always mark complete (never toggle back) and immediately reset done=0
  // so the chore shows as upcoming with the new date. For one-time: toggle done.
  const done = isRecurring ? 1 : (c.done ? 0 : 1);
  const todayISO = localDate();
  const todayDisplay = new Date().toLocaleDateString('en-US', { month:'short', day:'numeric', timeZone: getTimezone() });
  // A recurring chore counts once a day: tapping Done again the same day used
  // to log another completion (and points) and push the due date further out.
  if (isRecurring && c.last_done === todayDisplay) return res.status(409).json({ error: 'Already done today' });
  const nextDue = done ? computeNextDue(c.recurrence, c.next_due) : todayISO;
  const lastDone = done ? todayDisplay : c.last_done;
  const newStreak = done ? (c.streak || 0) + 1 : Math.max(0, (c.streak || 0) - 1);
  // Recurring chores: reset done=0 immediately after logging — they advance to next cycle
  const storedDone = isRecurring ? 0 : done;
  db.prepare('UPDATE chores SET done=?,last_done=?,next_due=?,streak=? WHERE id=?').run(storedDone, lastDone, nextDue, newStreak, c.id);
  if (done) {
    const memberId = req.user.sub === 'admin' ? null : Number(req.user.sub);
    const member = memberId ? db.prepare('SELECT * FROM family_members WHERE id=?').get(memberId) : null;
    db.prepare('INSERT INTO chore_completions (chore_id,member_id,member_name,points) VALUES (?,?,?,?)')
      .run(c.id, member?.id ?? null, member?.name ?? 'Admin', c.points || 1);
  } else if (!isRecurring) {
    // Undo (one-time chore only, recurring never toggles back through this route):
    // reverse the completion row that "Done" just created, so points/goal credit
    // don't stay permanently counted after the user un-does an accidental tap.
    const lastCompletion = db.prepare('SELECT id FROM chore_completions WHERE chore_id=? ORDER BY completed_at DESC LIMIT 1').get(c.id);
    if (lastCompletion) db.prepare('DELETE FROM chore_completions WHERE id=?').run(lastCompletion.id);
  }
  if (done && c.goal_id) {
    const g = db.prepare('SELECT * FROM household_goals WHERE id=?').get(c.goal_id);
    if (g) {
      const newProgress = Math.min(g.progress_target, g.progress_current + (c.goal_amount || 1));
      db.prepare('UPDATE household_goals SET progress_current=? WHERE id=?').run(newProgress, g.id);
    }
  } else if (!done && !isRecurring && c.goal_id) {
    const g = db.prepare('SELECT * FROM household_goals WHERE id=?').get(c.goal_id);
    if (g) {
      const newProgress = Math.max(0, g.progress_current - (c.goal_amount || 1));
      db.prepare('UPDATE household_goals SET progress_current=? WHERE id=?').run(newProgress, g.id);
    }
  }
  updateChoreStatuses();
  const newStatus = db.prepare('SELECT status FROM chores WHERE id=?').get(c.id)?.status || 'upcoming';
  res.json({ done: storedDone, completed: done === 1, next_due: nextDue, status: newStatus, points_earned: done ? (c.points || 1) : 0, streak: newStreak });
});

app.post('/api/chores/:id/photo', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const photo = parsePhotoDataUrl(req.body?.data);
  if (!photo) return res.status(400).json({ error: 'JPEG, PNG, WebP, GIF or HEIC image data required' });
  if (!db.prepare('SELECT id FROM chores WHERE id=?').get(id)) return res.status(404).json({ error: 'Not found' });
  const safe = `chore-${require('crypto').randomUUID()}.${photo.ext}`;
  try {
    await fs.promises.writeFile(path.join(PHOTOS_DIR, safe), photo.buf);
    const memberId = req.user.sub === 'admin' ? null : Number(req.user.sub);
    const completion = memberId
      ? db.prepare("SELECT id FROM chore_completions WHERE chore_id=? AND member_id=? ORDER BY completed_at DESC LIMIT 1").get(id, memberId)
      : db.prepare("SELECT id FROM chore_completions WHERE chore_id=? ORDER BY completed_at DESC LIMIT 1").get(id);
    if (completion) {
      db.prepare("UPDATE chore_completions SET photo_filename=? WHERE id=?").run(safe, completion.id);
    }
    res.json({ ok: true, filename: safe });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/chores/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const chore = db.prepare('SELECT id FROM chores WHERE id=?').get(id);
  if (!chore) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM chore_completions WHERE chore_id=?').run(id);
  db.prepare('DELETE FROM chores WHERE id=?').run(id);
  res.json({ ok: true });
});

app.get('/api/chores/history', requireAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const rows = db.prepare(`
    SELECT cc.*, c.name as chore_name
    FROM chore_completions cc
    LEFT JOIN chores c ON cc.chore_id = c.id
    ORDER BY cc.completed_at DESC
    LIMIT ?
  `).all(limit);
  res.json(rows);
});

app.get('/api/chores/:id/history', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM chore_completions WHERE chore_id=? ORDER BY completed_at DESC LIMIT 20
  `).all(Number(req.params.id));
  res.json(rows);
});

// ── Routes: Rewards ───────────────────────────────────────────────────────────
// Spendable balance = lifetime chore points earned minus lifetime points
// already redeemed. Deliberately separate from the weekly leaderboard above.
function getAvailablePoints(memberId) {
  const earned = db.prepare('SELECT COALESCE(SUM(points),0) as t FROM chore_completions WHERE member_id=?').get(memberId).t;
  const spent = db.prepare('SELECT COALESCE(SUM(points_spent),0) as t FROM reward_redemptions WHERE member_id=?').get(memberId).t;
  return earned - spent;
}

app.get('/api/rewards', requireAuth, (req, res) => {
  const rewards = db.prepare('SELECT * FROM rewards ORDER BY cost_points ASC').all();
  const members = db.prepare('SELECT id, name, color, initials FROM family_members ORDER BY created_at').all();
  const balances = members.map(m => ({ ...m, available_points: getAvailablePoints(m.id) }));
  res.json({ rewards, balances });
});

app.post('/api/rewards', requireAdmin, (req, res) => {
  const { name, cost_points, emoji='🎁' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const cost = parseInt(cost_points);
  if (!cost || cost <= 0) return res.status(400).json({ error: 'cost_points must be a positive number' });
  const row = db.prepare('INSERT INTO rewards (name,cost_points,emoji) VALUES (?,?,?) RETURNING *').get(name.trim(), cost, emoji);
  res.json(row);
});

app.put('/api/rewards/:id', requireAdmin, (req, res) => {
  const { name, cost_points, emoji='🎁', active=1 } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const cost = parseInt(cost_points);
  if (!cost || cost <= 0) return res.status(400).json({ error: 'cost_points must be a positive number' });
  const row = db.prepare('UPDATE rewards SET name=?,cost_points=?,emoji=?,active=? WHERE id=? RETURNING *')
    .get(name.trim(), cost, emoji, active ? 1 : 0, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.delete('/api/rewards/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM rewards WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/rewards/redemptions', requireAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const rows = db.prepare(`
    SELECT rr.*, fm.name as member_name, fm.color as member_color
    FROM reward_redemptions rr LEFT JOIN family_members fm ON fm.id = rr.member_id
    ORDER BY rr.redeemed_at DESC LIMIT ?
  `).all(limit);
  res.json(rows);
});

app.post('/api/rewards/:id/redeem', requireAuth, (req, res) => {
  // Members can only redeem their own points — admin may redeem on behalf of
  // any member (mirrors the chore-completion pattern: never trust a client-
  // supplied member_id for a non-admin session).
  const memberId = req.user.role === 'admin' ? Number(req.body?.member_id) : Number(req.user.sub);
  if (!memberId) return res.status(400).json({ error: 'member_id required' });
  const reward = db.prepare('SELECT * FROM rewards WHERE id=? AND active=1').get(Number(req.params.id));
  if (!reward) return res.status(404).json({ error: 'Reward not found' });
  const member = db.prepare('SELECT id FROM family_members WHERE id=?').get(memberId);
  if (!member) return res.status(404).json({ error: 'Member not found' });
  const available = getAvailablePoints(memberId);
  if (available < reward.cost_points) return res.status(400).json({ error: `Not enough points — has ${available}, needs ${reward.cost_points}` });
  const row = db.prepare('INSERT INTO reward_redemptions (member_id,reward_id,reward_name,points_spent) VALUES (?,?,?,?) RETURNING *')
    .get(memberId, reward.id, reward.name, reward.cost_points);
  broadcastSSE('rewards', { action: 'reload' });
  res.json({ ...row, remaining_points: available - reward.cost_points });
});

// ── Routes: Grocery ───────────────────────────────────────────────────────────
app.get('/api/grocery', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM grocery ORDER BY checked, category, created_at').all());
});

app.get('/api/grocery/history', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT name, count FROM grocery_history ORDER BY count DESC LIMIT 8').all());
});

app.post('/api/grocery', requireAuth, (req, res) => {
  const { name, category, qty = '' } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const r = db.prepare('INSERT INTO grocery (name,category,qty) VALUES (?,?,?)').run(name.trim(), category||'Other', qty);
  const histName = name.trim().toLowerCase();
  db.prepare('INSERT INTO grocery_history (name,count,last_used) VALUES (?,1,?) ON CONFLICT(name) DO UPDATE SET count=count+1, last_used=?')
    .run(histName, localDate(), localDate());
  const newItem = { id: r.lastInsertRowid, name: name.trim(), category: category||'Other', qty, checked: 0 };
  broadcastSSE('grocery', { action: 'add', item: newItem });
  res.json(newItem);
});

app.put('/api/grocery/:id', requireAuth, (req, res) => {
  const item = db.prepare('SELECT * FROM grocery WHERE id=?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const { qty, name, category } = req.body || {};
  db.prepare('UPDATE grocery SET qty=?,name=?,category=? WHERE id=?').run(
    qty ?? item.qty,
    name?.trim() || item.name,
    category || item.category,
    req.params.id
  );
  res.json({ ...item, qty: qty ?? item.qty, name: name?.trim() || item.name, category: category || item.category });
});

app.put('/api/grocery/:id/toggle', requireAuth, (req, res) => {
  const item = db.prepare('SELECT checked FROM grocery WHERE id=?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const checked = item.checked ? 0 : 1;
  db.prepare('UPDATE grocery SET checked=? WHERE id=?').run(checked, req.params.id);
  broadcastSSE('grocery', { action: 'toggle', id: Number(req.params.id), checked });
  res.json({ checked });
});

app.delete('/api/grocery/checked', requireAuth, (req, res) => {
  db.prepare('DELETE FROM grocery WHERE checked=1').run();
  broadcastSSE('grocery', { action: 'clear_checked' });
  res.json({ ok: true });
});

app.delete('/api/grocery/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM grocery WHERE id=?').run(req.params.id);
  broadcastSSE('grocery', { action: 'remove', id: Number(req.params.id) });
  res.json({ ok: true });
});

app.post('/api/grocery/from-meals', requireAuth, (req, res) => {
  const { days } = req.body || {};
  if (!Array.isArray(days) || days.length === 0) return res.status(400).json({ error: 'days required' });
  const mealRows = days.map(d => db.prepare('SELECT * FROM meals WHERE day=?').get(d)).filter(Boolean);
  const recipeIds = new Set();
  for (const m of mealRows) {
    if (m.dinner_recipe_id) recipeIds.add(m.dinner_recipe_id);
    if (m.breakfast_recipe_id) recipeIds.add(m.breakfast_recipe_id);
    if (m.lunch_recipe_id) recipeIds.add(m.lunch_recipe_id);
  }
  if (recipeIds.size === 0) return res.json({ added: 0, skipped: 0 });
  const existing = new Set(db.prepare('SELECT name FROM grocery WHERE checked=0').all().map(r => r.name.toLowerCase()));
  let added = 0, skipped = 0;
  const ins = db.prepare("INSERT INTO grocery (name,category) VALUES (?,?)");
  for (const rid of recipeIds) {
    const recipe = db.prepare('SELECT * FROM recipes WHERE id=?').get(rid);
    if (!recipe) { skipped++; continue; }
    let ingredients;
    try { ingredients = JSON.parse(recipe.ingredients || '[]'); } catch { ingredients = []; }
    if (!Array.isArray(ingredients) || ingredients.length === 0) { skipped++; continue; }
    for (const ing of ingredients) {
      const name = (typeof ing === 'string' ? ing : (ing.name || ing.ingredient || '')).trim();
      if (!name) continue;
      if (existing.has(name.toLowerCase())) { skipped++; continue; }
      ins.run(name, 'Ingredients');
      existing.add(name.toLowerCase());
      added++;
    }
  }
  res.json({ added, skipped });
});

// ── Routes: Meals ─────────────────────────────────────────────────────────────
app.get('/api/meals', requireAuth, (req, res) => {
  const order = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const rows = db.prepare('SELECT * FROM meals').all();
  rows.sort((a,b) => order.indexOf(a.day) - order.indexOf(b.day));
  res.json(rows);
});

const VALID_MEAL_DAYS = new Set(['Mon','Tue','Wed','Thu','Fri','Sat','Sun']);
app.put('/api/meals/:day', requireAuth, (req, res) => {
  if (!VALID_MEAL_DAYS.has(req.params.day)) return res.status(400).json({ error: 'Invalid day' });
  const existing = db.prepare('SELECT * FROM meals WHERE day=?').get(req.params.day) || {};
  const meal      = req.body?.meal      ?? existing.meal      ?? '';
  const breakfast = req.body?.breakfast ?? existing.breakfast ?? '';
  const lunch     = req.body?.lunch     ?? existing.lunch     ?? '';
  const dinner_recipe_id    = req.body?.dinner_recipe_id    !== undefined ? (req.body.dinner_recipe_id||null)    : (existing.dinner_recipe_id||null);
  const breakfast_recipe_id = req.body?.breakfast_recipe_id !== undefined ? (req.body.breakfast_recipe_id||null) : (existing.breakfast_recipe_id||null);
  const lunch_recipe_id     = req.body?.lunch_recipe_id     !== undefined ? (req.body.lunch_recipe_id||null)     : (existing.lunch_recipe_id||null);
  db.prepare('INSERT OR REPLACE INTO meals (day,meal,breakfast,lunch,dinner_recipe_id,breakfast_recipe_id,lunch_recipe_id) VALUES (?,?,?,?,?,?,?)').run(req.params.day, meal, breakfast, lunch, dinner_recipe_id, breakfast_recipe_id, lunch_recipe_id);
  res.json({ ok: true });
});

// ── Routes: Meal AI Suggest ───────────────────────────────────────────────────
app.post('/api/meals/suggest', requireAuth, async (req, res) => {
  try {
    const pantry = db.prepare('SELECT name, quantity, unit FROM pantry_items WHERE quantity > 0').all();
    const recent_meals = db.prepare("SELECT DISTINCT meal FROM meals WHERE meal != '' AND meal IS NOT NULL").all();
    const dietaryGoal = gs('dietary_goal') || '';
    const dietaryRestrictions = gs('dietary_restrictions') || '';
    let dietaryClause = '';
    if (dietaryGoal) dietaryClause += ` Goal: ${dietaryGoal}.`;
    if (dietaryRestrictions) dietaryClause += ` Dietary restrictions: ${dietaryRestrictions}. Strictly honor these — never suggest meals that violate them.`;
    const result = await callAi(
      `You are a meal planning assistant. Given pantry items and recent meals, suggest 7 dinners.${dietaryClause} Return a JSON array with exactly 7 items: [{day:"Monday",meal:"...",reason:"..."}]. Use the days Monday through Sunday. Avoid recent meals. Use pantry items where possible.`,
      JSON.stringify({ pantry, recent_meals })
    );
    if (!result || !Array.isArray(result)) {
      return res.status(500).json({ error: 'AI unavailable' });
    }
    res.json({ meals: result });
  } catch (e) {
    console.error('[ai] meal suggest error:', e?.message);
    res.status(500).json({ error: 'AI unavailable' });
  }
});

// ── Routes: Inbox ─────────────────────────────────────────────────────────────
app.get('/api/inbox', requireAuth, (req, res) => {
  res.json({
    pending: db.prepare('SELECT * FROM inbox ORDER BY created_at DESC').all(),
    recent:  db.prepare('SELECT * FROM recently_added ORDER BY added_at DESC LIMIT 10').all(),
  });
});

app.post('/api/inbox/:id/accept', requireAuth, (req, res) => {
  const item = db.prepare('SELECT * FROM inbox WHERE id=?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const rawDate = req.body?.date || item.event_date;
  const date = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
  if (!date) return res.status(400).json({ error: 'Valid date (YYYY-MM-DD) required' });
  const time = item.event_time || 'All day';
  db.prepare('INSERT INTO events (title,date,time,calendar,color,source) VALUES (?,?,?,?,?,?)')
    .run(item.event_name, date, time, 'kith', '#34C759', 'email');
  db.prepare('INSERT INTO recently_added (event_name,event_date,source) VALUES (?,?,?)')
    .run(item.event_name, date, 'Email');
  db.prepare('DELETE FROM inbox WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/inbox/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM inbox WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

app.post('/api/inbox/upload', requireAuth, async (req, res) => {
  const { filename = '', data } = req.body || {};
  if (!data || typeof data !== 'string') return res.status(400).json({ error: 'data required' });

  const isPdf = filename.toLowerCase().endsWith('.pdf') || data.startsWith('data:application/pdf');
  const isImage = /^data:image\//.test(data);
  if (!isPdf && !isImage) return res.status(400).json({ error: 'only images and PDFs are supported' });

  try {
    let events = [];
    const base64 = data.includes(',') ? data.split(',')[1] : data;

    if (isPdf) {
      const pdfParse = require('pdf-parse');
      const buf = Buffer.from(base64, 'base64');
      const pdf = await pdfParse(buf);
      const text = pdf.text.slice(0, 4000);
      const result = await callAiForEvent(filename, text);
      if (result?.event_name) events = [result];
    } else {
      const mimeType = data.split(';')[0].replace('data:', '') || 'image/jpeg';
      events = await callAiWithMedia(base64, mimeType);
    }

    const insert = db.prepare('INSERT INTO inbox (subject,event_name,event_date,event_time,recurrence,confidence) VALUES (?,?,?,?,?,?)');
    let count = 0;
    for (const ev of events) {
      if (!ev.event_name) continue;
      insert.run(filename || 'Uploaded file', ev.event_name, ev.event_date || '', ev.event_time || 'All day', ev.recurrence || 'One-time', ev.confidence || 'medium');
      count++;
    }
    res.json({ ok: true, count });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Routes: ICS ───────────────────────────────────────────────────────────────
app.get('/api/ics/sources', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM ics_sources ORDER BY created_at').all());
});

app.post('/api/ics/sources', requireAdmin, async (req, res) => {
  const { name, color } = req.body;
  const url = (req.body.url || '').replace(/^webcal:\/\//i, 'https://');
  if (!name?.trim() || !url.trim()) return res.status(400).json({ error: 'name and url required' });
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'url must start with http:// or https://' });
  try {
    const r = db.prepare('INSERT INTO ics_sources (name,url,color) VALUES (?,?,?)').run(name, url, color||'#3B82F6');
    const source = db.prepare('SELECT * FROM ics_sources WHERE id=?').get(r.lastInsertRowid);
    const count = await syncICSSource(source);
    res.json({ ...source, events_imported: count });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/ics/sources/:id', requireAdmin, async (req, res) => {
  const { name, url, color } = req.body || {};
  if (!name?.trim() || !url?.trim()) return res.status(400).json({ error: 'name and url required' });
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'url must start with http:// or https://' });
  db.prepare('UPDATE ics_sources SET name=?,url=?,color=? WHERE id=?').run(name.trim(), url.trim(), color||'#3B82F6', req.params.id);
  const source = db.prepare('SELECT * FROM ics_sources WHERE id=?').get(req.params.id);
  try {
    const count = await syncICSSource(source);
    res.json({ source, count });
  } catch (e) {
    res.status(500).json({ error: `Saved but sync failed: ${e.message}` });
  }
});

app.delete('/api/ics/sources/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM events WHERE source=?').run(`ics-${req.params.id}`);
  db.prepare('DELETE FROM ics_sources WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

app.post('/api/ics/sync', requireAdmin, async (req, res) => {
  const sources = db.prepare('SELECT * FROM ics_sources WHERE enabled=1').all();
  let total = 0;
  for (const src of sources) {
    try { total += await syncICSSource(src); } catch (e) { /* skip */ }
  }
  res.json({ ok: true, total_events: total });
});

app.get('/api/ics/export', (req, res) => {
  const storedToken = db.prepare("SELECT value FROM settings WHERE key='ics_export_token'").get()?.value || '';
  if (!storedToken || !safeCompare(req.query.token || '', storedToken)) return res.status(401).send('Unauthorized');
  // Kith's own events only: imported calendars (ics-*) and holidays already exist on the subscriber's devices
  const events = db.prepare("SELECT * FROM events WHERE COALESCE(source,'') NOT IN ('bill','holiday') AND COALESCE(source,'') NOT LIKE 'ics-%' ORDER BY date").all();
  const esc = s => (s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
  // Times stored as "3:30 PM" — parse correctly before building ISO string
  const parseTime12 = timeStr => {
    const m = timeStr.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (!m) return { h: 0, min: 0 };
    let h = parseInt(m[1]), min = parseInt(m[2]);
    const ap = m[3].toUpperCase();
    if (ap === 'PM' && h !== 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
    return { h, min };
  };
  const fmtDt = (dateStr, timeStr) => {
    if (!timeStr || timeStr === 'All day') return `DTSTART;VALUE=DATE:${dateStr.replace(/-/g, '')}`;
    const { h, min } = parseTime12(timeStr);
    return `DTSTART:${zonedToUtc(dateStr, h, min).toISOString().replace(/[-:]/g,'').split('.')[0]}Z`;
  };
  const fmtDtEnd = (dateStr, timeStr, endTimeStr, duration) => {
    if (!timeStr || timeStr === 'All day') {
      const next = new Date(zonedToUtc(dateStr, 12, 0).getTime() + 24 * 3600_000);
      return `DTEND;VALUE=DATE:${localDate(next).replace(/-/g, '')}`;
    }
    let d;
    if (endTimeStr) {
      const { h, min } = parseTime12(endTimeStr);
      d = zonedToUtc(dateStr, h, min);
    } else {
      const { h, min } = parseTime12(timeStr);
      d = new Date(zonedToUtc(dateStr, h, min).getTime() + (parseInt(duration) || 1) * 3600_000);
    }
    return `DTEND:${d.toISOString().replace(/[-:]/g,'').split('.')[0]}Z`;
  };
  let cal = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kith//Family Dashboard//EN',
    'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:Kith',
  ];
  for (const ev of events) {
    const stamp = (ev.created_at || new Date().toISOString()).replace(/[-:]/g,'').replace(' ','T').split('.')[0] + 'Z';
    cal.push('BEGIN:VEVENT');
    cal.push(fmtDt(ev.date, ev.time));
    cal.push(fmtDtEnd(ev.date, ev.time, ev.end_time, ev.duration));
    cal.push(`SUMMARY:${esc(ev.title)}`);
    if (ev.notes) cal.push(`DESCRIPTION:${esc(ev.notes)}`);
    cal.push(`UID:${ev.ics_uid || ev.id + '@kith'}`);
    cal.push(`DTSTAMP:${stamp}`);
    cal.push('END:VEVENT');
  }
  cal.push('END:VCALENDAR');
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.send(cal.join('\r\n'));
});

// ── Routes: Push ──────────────────────────────────────────────────────────────
app.get('/api/push/vapid-key', (req, res) => {
  res.json({ publicKey: app._vapidPublic });
});

app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const { endpoint, keys } = req.body || {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) return res.status(400).json({ error: 'Invalid subscription' });
  db.prepare('INSERT OR REPLACE INTO push_subscriptions (endpoint,p256dh,auth) VALUES (?,?,?)').run(endpoint, keys.p256dh, keys.auth);
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', requireAuth, (req, res) => {
  const { endpoint } = req.body;
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(endpoint);
  res.json({ ok: true });
});

app.post('/api/push/test', requireAuth, async (req, res) => {
  const subs = db.prepare('SELECT * FROM push_subscriptions').all();
  await sendPushToAll({ title: 'Kith', body: 'Push notifications are working!', tag: 'test' });
  res.json({ ok: true, sent: subs.length });
});

app.post('/api/push/pantry-photo-prompt', requireAuth, async (req, res) => {
  const subs = db.prepare('SELECT * FROM push_subscriptions').all();
  await sendPushToAll({ title: 'Kith', body: "Add your groceries to the pantry — open Pantry and tap Add from Photo.", tag: 'pantry-photo' });
  res.json({ ok: true, sent: subs.length });
});

// ── Routes: Settings ──────────────────────────────────────────────────────────
const SETTINGS_SENSITIVE = new Set(['email_webhook_secret','anthropic_api_key','ai_api_key','beehiiv_api_key','youtube_api_key','etsy_api_key','teslemetry_api_key','aviationstack_api_key','lastfm_api_key','nextdns_api_key','beszel_user','beszel_pass','jwt_secret','vapid_public','vapid_private','admin_pin_hash','resend_api_key','ha_webhook_secret','smart_home_token','ha_token','homey_token','plex_token','spotify_refresh_token','moen_pass','unifi_pass','wifi_password','smtp_pass','imap_pass','smtp_user','imap_user']);
// Readable by the admin (shown on the admin page) but not by every member.
const SETTINGS_ADMIN_ONLY = new Set(['ics_export_token', 'email_unsubscribe_token']);
app.get('/api/settings', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT key,value FROM settings').all();
  const admin = req.user.role === 'admin';
  res.json(Object.fromEntries(rows.filter(r=>!SETTINGS_SENSITIVE.has(r.key) && (admin || !SETTINGS_ADMIN_ONLY.has(r.key))).map(r=>[r.key,r.value])));
});

app.put('/api/settings', requireAdmin, (req, res) => {
  const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  for (const [k, v] of Object.entries(req.body)) {
    if (!SETTINGS_SENSITIVE.has(k)) upd.run(k, String(v));
  }
  if ('weather_lat' in req.body || 'weather_lon' in req.body || 'temperature_unit' in req.body) _weatherCache = null;
  if ('news_feed' in req.body) { _newsCache = null; _newsCacheAt = 0; }
  if ('sports_leagues' in req.body) { for (const k of Object.keys(_sportsCache)) delete _sportsCache[k]; }
  res.json({ ok: true });
});

app.get('/api/settings/webhook-secret', requireAdmin, (req, res) => {
  const val = db.prepare("SELECT value FROM settings WHERE key='email_webhook_secret'").get()?.value || '';
  res.json({ secret: val });
});
app.put('/api/settings/webhook-secret', requireAdmin, (req, res) => {
  const secret = req.body?.secret || require('crypto').randomBytes(24).toString('hex');
  db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('email_webhook_secret', String(secret));
  // .kith-webhook-secret is a plain-text setup note for pasting into the
  // Cloudflare Worker's `wrangler secret put` — it isn't read by any code
  // here, so without this it would silently go stale on rotation and could
  // mislead a future re-paste into the Worker, breaking the webhook auth
  // without any visible error. Rewriting it here keeps it a live mirror.
  try {
    require('fs').writeFileSync(
      path.join(__dirname, '.kith-webhook-secret'),
      `KITH_WEBHOOK_SECRET=${secret}\n\nPaste this into Kith → Settings → Email → Webhook secret\n`
    );
  } catch {}
  res.json({ secret });
});

app.put('/api/settings/ai-key', requireAdmin, (req, res) => {
  const { provider, key } = req.body;
  const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  if (provider) upd.run('ai_provider', String(provider));
  if (key !== undefined) upd.run('ai_api_key', String(key));
  res.json({ ok: true });
});

app.get('/api/settings/integrations', requireAdmin, (req, res) => {
  const get = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  res.json({
    has_anthropic:     !!(get('anthropic_api_key') || process.env.ANTHROPIC_API_KEY),
    has_beehiiv:       !!get('beehiiv_api_key'),
    has_youtube:       !!get('youtube_api_key'),
    has_etsy:          !!get('etsy_api_key'),
    has_teslemetry:    !!get('teslemetry_api_key'),
    has_aviationstack: !!get('aviationstack_api_key'),
    has_lastfm:        !!(get('lastfm_api_key') && get('lastfm_user')),
    lastfm_user:       get('lastfm_user') || '',
    has_nextdns:       !!get('nextdns_api_key'),
    has_beszel:        !!(get('beszel_url') && get('beszel_user')),
    beszel_url:        get('beszel_url'),
    has_plex:          !!(get('plex_url') && get('plex_token')),
    plex_url:          get('plex_url'),
    has_moen:          !!(get('moen_user') && get('moen_pass')),
    has_unifi:         !!(get('unifi_url') && get('unifi_user') && get('unifi_pass')),
    unifi_url:         get('unifi_url'),
    unifi_site:        get('unifi_site') || 'default',
    unifi_pull_interval: get('unifi_pull_interval') || '60',
    ha_moen_flow:      get('ha_moen_flow'),
    ha_moen_pressure:  get('ha_moen_pressure'),
    ha_moen_daily:     get('ha_moen_daily'),
    ha_power_daily:    get('ha_power_daily'),
    ha_moen_mode:      get('ha_moen_mode'),
    ha_moen_alert:     get('ha_moen_alert'),
    ha_unifi_clients:  get('ha_unifi_clients'),
    ha_unifi_rx:       get('ha_unifi_rx'),
    ha_unifi_tx:       get('ha_unifi_tx'),
    ha_unifi_ap_count: get('ha_unifi_ap_count'),
    ha_person_entities:  get('ha_person_entities'),
    ha_climate_entity:   get('ha_climate_entity'),
    ha_media_entity:     get('ha_media_entity'),
    presence_source:     get('presence_source') || 'both',
    ha_sensor_entities:    get('ha_sensor_entities'),
    homey_sensor_devices:  get('homey_sensor_devices'),
    homey_person_devices: get('homey_person_devices'),
    homey_climate_device: get('homey_climate_device'),
    ai_provider:          get('ai_provider') || 'gemini',
    has_ai_key:           !!get('ai_api_key'),
  });
});
app.put('/api/settings/integrations', requireAdmin, (req, res) => {
  const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  if (req.body.anthropic_api_key     !== undefined) upd.run('anthropic_api_key',     String(req.body.anthropic_api_key));
  if (req.body.beehiiv_api_key       !== undefined) upd.run('beehiiv_api_key',       String(req.body.beehiiv_api_key));
  if (req.body.youtube_api_key       !== undefined) upd.run('youtube_api_key',       String(req.body.youtube_api_key));
  if (req.body.etsy_api_key          !== undefined) upd.run('etsy_api_key',          String(req.body.etsy_api_key));
  if (req.body.teslemetry_api_key    !== undefined) upd.run('teslemetry_api_key',    String(req.body.teslemetry_api_key));
  if (req.body.aviationstack_api_key !== undefined) upd.run('aviationstack_api_key', String(req.body.aviationstack_api_key));
  if (req.body.lastfm_api_key        !== undefined) upd.run('lastfm_api_key',        String(req.body.lastfm_api_key));
  if (req.body.lastfm_user           !== undefined) upd.run('lastfm_user',           String(req.body.lastfm_user));
  if (req.body.nextdns_api_key       !== undefined) upd.run('nextdns_api_key',       String(req.body.nextdns_api_key));
  if (req.body.beszel_url            !== undefined) upd.run('beszel_url',            String(req.body.beszel_url));
  if (req.body.beszel_user           !== undefined) upd.run('beszel_user',           String(req.body.beszel_user));
  if (req.body.beszel_pass           !== undefined) upd.run('beszel_pass',           String(req.body.beszel_pass));
  if (req.body.plex_url              !== undefined) upd.run('plex_url',              String(req.body.plex_url));
  if (req.body.plex_token            !== undefined) upd.run('plex_token',            String(req.body.plex_token));
  if (req.body.moen_user             !== undefined) upd.run('moen_user',             String(req.body.moen_user));
  if (req.body.moen_pass             !== undefined) upd.run('moen_pass',             String(req.body.moen_pass));
  if (req.body.unifi_url             !== undefined) upd.run('unifi_url',             String(req.body.unifi_url));
  if (req.body.unifi_user            !== undefined) upd.run('unifi_user',            String(req.body.unifi_user));
  if (req.body.unifi_pass            !== undefined) upd.run('unifi_pass',            String(req.body.unifi_pass));
  if (req.body.unifi_site            !== undefined) upd.run('unifi_site',            String(req.body.unifi_site));
  if (req.body.unifi_pull_interval   !== undefined) upd.run('unifi_pull_interval',   String(req.body.unifi_pull_interval));
  let clearMoenCache = false, clearUnifiCache = false;
  if (req.body.ha_moen_flow     !== undefined) { upd.run('ha_moen_flow',     String(req.body.ha_moen_flow));     clearMoenCache = true; }
  if (req.body.ha_moen_pressure !== undefined) { upd.run('ha_moen_pressure', String(req.body.ha_moen_pressure)); clearMoenCache = true; }
  if (req.body.ha_moen_daily    !== undefined) { upd.run('ha_moen_daily',    String(req.body.ha_moen_daily));    clearMoenCache = true; }
  if (req.body.ha_power_daily   !== undefined) upd.run('ha_power_daily',   String(req.body.ha_power_daily));
  if (req.body.ha_moen_mode     !== undefined) { upd.run('ha_moen_mode',     String(req.body.ha_moen_mode));     clearMoenCache = true; }
  if (req.body.ha_moen_alert    !== undefined) { upd.run('ha_moen_alert',    String(req.body.ha_moen_alert));    clearMoenCache = true; }
  if (req.body.ha_unifi_clients   !== undefined) { upd.run('ha_unifi_clients',   String(req.body.ha_unifi_clients));   clearUnifiCache = true; }
  if (req.body.ha_unifi_rx        !== undefined) { upd.run('ha_unifi_rx',        String(req.body.ha_unifi_rx));        clearUnifiCache = true; }
  if (req.body.ha_unifi_tx        !== undefined) { upd.run('ha_unifi_tx',        String(req.body.ha_unifi_tx));        clearUnifiCache = true; }
  if (req.body.ha_unifi_ap_count  !== undefined) { upd.run('ha_unifi_ap_count',  String(req.body.ha_unifi_ap_count));  clearUnifiCache = true; }
  let clearPersonCache = false, clearClimateCache = false;
  if (req.body.ha_person_entities   !== undefined) { upd.run('ha_person_entities',   String(req.body.ha_person_entities));   clearPersonCache = true; }
  if (req.body.presence_source      !== undefined) { upd.run('presence_source',      String(req.body.presence_source));      clearPersonCache = true; }
  if (req.body.ha_climate_entity    !== undefined) { upd.run('ha_climate_entity',    String(req.body.ha_climate_entity));    clearClimateCache = true; }
  if (req.body.ha_media_entity      !== undefined) { upd.run('ha_media_entity',      String(req.body.ha_media_entity));      _lastfmCache = null; _lastfmCacheAt = 0; _haWsTrackedCache = null; }
  if (req.body.ha_sensor_entities   !== undefined) { upd.run('ha_sensor_entities',   String(req.body.ha_sensor_entities));   delete _wCache['ha_sensors']; }
  if (req.body.homey_sensor_devices !== undefined) { upd.run('homey_sensor_devices', String(req.body.homey_sensor_devices)); delete _wCache['ha_sensors']; }
  if (req.body.homey_person_devices !== undefined) { upd.run('homey_person_devices', String(req.body.homey_person_devices)); clearPersonCache = true; }
  if (req.body.homey_climate_device !== undefined) { upd.run('homey_climate_device', String(req.body.homey_climate_device)); clearClimateCache = true; }
  // Clear widget cache so next poll picks up the new entity IDs immediately
  if (clearMoenCache)   { delete _wCache['moen:ha']; delete _wCache['moen:direct']; }
  if (clearUnifiCache)  { for (const k of Object.keys(_wCache)) if (k.startsWith('unifi:')) delete _wCache[k]; }
  if (clearPersonCache) { delete _wCache['who_home']; }
  if (clearClimateCache){ delete _wCache['thermostat']; }
  res.json({ ok: true });
});

// ── WiFi QR ───────────────────────────────────────────────────────────────────
const QRCode = require('qrcode');

app.put('/api/settings/wifi', requireAdmin, (req, res) => {
  const { wifi_ssid, wifi_password } = req.body;
  const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  if (wifi_ssid    !== undefined) upd.run('wifi_ssid',    String(wifi_ssid));
  if (wifi_password !== undefined) upd.run('wifi_password', String(wifi_password));
  res.json({ ok: true });
});

app.get('/api/wifi/qr', requireAuth, async (req, res) => {
  const gs = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const ssid = gs('wifi_ssid');
  const password = gs('wifi_password');
  if (!ssid) return res.status(404).json({ error: 'WiFi not configured' });
  // Escape chars that have special meaning in the WiFi QR format
  const esc = s => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/"/g, '\\"').replace(/:/g, '\\:');
  const wifiStr = `WIFI:T:WPA;S:${esc(ssid)};P:${esc(password)};;`;
  const dataUrl = await QRCode.toDataURL(wifiStr, {
    width: 300, margin: 2,
    color: { dark: '#FFFFFF', light: '#1A1B21' },
  });
  res.json({ dataUrl, ssid });
});

app.put('/api/settings/email', requireAdmin, (req, res) => {
  const { resend_api_key, resend_from, email_to, daily_summary_time, kith_url, weekly_digest_enabled, daily_summary_enabled } = req.body;
  const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  if (resend_api_key)       upd.run('resend_api_key',      String(resend_api_key));
  if (resend_from  !== undefined) upd.run('resend_from',   String(resend_from));
  if (email_to     !== undefined) upd.run('email_to',      String(email_to));
  if (daily_summary_time !== undefined) upd.run('daily_summary_time', String(daily_summary_time));
  if (kith_url     !== undefined) upd.run('kith_url',      String(kith_url));
  if (weekly_digest_enabled !== undefined) upd.run('weekly_digest_enabled', weekly_digest_enabled ? '1' : '0');
  if (daily_summary_enabled !== undefined) upd.run('daily_summary_enabled', daily_summary_enabled ? '1' : '0');
  res.json({ ok: true });
});

// Inbox scanning (IMAP) credentials. imap_user/imap_pass are on SETTINGS_SENSITIVE, so the generic
// PUT /api/settings silently drops them (the UI's Save used to report success without saving).
app.get('/api/settings/imap', requireAdmin, (req, res) => {
  const get = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  res.json({
    imap_host: get('imap_host'), imap_port: get('imap_port'), imap_user: get('imap_user'),
    has_password: !!get('imap_pass'), imap_enabled: get('imap_enabled'), imap_poll_interval: get('imap_poll_interval'),
  });
});

app.put('/api/settings/imap', requireAdmin, (req, res) => {
  const b = req.body || {};
  const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  for (const k of ['imap_host', 'imap_port', 'imap_user', 'imap_enabled', 'imap_poll_interval']) {
    if (b[k] !== undefined) upd.run(k, String(b[k]));
  }
  if (b.imap_pass) upd.run('imap_pass', String(b.imap_pass)); // write-only; never returned
  _lastImapPoll = 0; // credentials changed — poll on the next minute tick instead of waiting out the interval
  res.json({ ok: true });
});

// ── Sports (ESPN) ─────────────────────────────────────────────────────────────
const _sportsCache = {};
const _sportsCacheAt = {};
const SPORTS_TTL = 2 * 60 * 1000;
const ESPN_PATHS = {
  nfl:'football/nfl', nba:'basketball/nba', mlb:'baseball/mlb', nhl:'hockey/nhl',
  mls:'soccer/usa.1', epl:'soccer/eng.1', ucl:'soccer/uefa.champions',
  wwc:'soccer/fifa.womens.world', wc:'soccer/fifa.world',
  ncaaf:'football/college-football', ncaab:'basketball/mens-college-basketball',
  wnba:'basketball/wnba', pga:'golf/pga', atp:'tennis/atp',
  nascar:'racing/nascar', f1:'racing/f1',
};

app.get('/api/sports', requireAuth, async (req, res) => {
  const getSetting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const leagues = (getSetting('sports_leagues') || 'nba,nfl,mlb,nhl').split(',').filter(Boolean);
  const customPaths = (getSetting('custom_sport_paths') || '').split(',').map(s=>s.trim()).filter(Boolean);
  const customEntries = customPaths.map(p => ({ key: `custom:${p}`, path: p }));
  const now = Date.now();
  const results = [];
  const leagueEntries = leagues.map(l => ({ key: l, path: ESPN_PATHS[l] })).filter(e => e.path);
  await Promise.all([...leagueEntries, ...customEntries].map(async ({ key, path: espnPath }) => {
    const league = key;
    if (_sportsCache[league] && now - _sportsCacheAt[league] < SPORTS_TTL) {
      results.push(..._sportsCache[league]); return;
    }
    try {
      const data = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${espnPath}/scoreboard`, { signal: AbortSignal.timeout(8000) }).then(r => r.json());
      const games = (data.events || []).map(ev => {
        const comp = ev.competitions[0];
        const home = comp.competitors.find(c => c.homeAway === 'home');
        const away = comp.competitors.find(c => c.homeAway === 'away');
        const st = comp.status?.type;
        return {
          id: ev.id, league: league.toUpperCase(),
          home: { abbr: home?.team?.abbreviation, score: home?.score },
          away: { abbr: away?.team?.abbreviation, score: away?.score },
          state: st?.state, detail: st?.shortDetail,
        };
      });
      _sportsCache[league] = games;
      _sportsCacheAt[league] = now;
      results.push(...games);
    } catch { if (_sportsCache[league]) results.push(..._sportsCache[league]); }
  }));
  // Optional team filter: "ATL" matches any league, "NBA:ATL" only that league.
  const teams = (getSetting('sports_teams') || '').split(',').map(t => t.trim().toUpperCase()).filter(Boolean);
  const TEAMLESS = new Set(['F1', 'PGA', 'NASCAR', 'ATP']);
  const matches = (g, abbr) => abbr && (teams.includes(abbr.toUpperCase()) || teams.includes(`${g.league}:${abbr.toUpperCase()}`));
  res.json(teams.length ? results.filter(g => TEAMLESS.has(g.league) || matches(g, g.home?.abbr) || matches(g, g.away?.abbr)) : results);
});

// ── News (RSS) ─────────────────────────────────────────────────────────────────
let _newsCache = null;
let _newsCacheAt = 0;
const NEWS_TTL = 15 * 60 * 1000;

function decodeXmlEntities(s) {
  return s.replace(/&apos;/g,"'").replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi,(_,h)=>String.fromCharCode(parseInt(h,16)));
}

function parseRSS(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml)) !== null && items.length < 10) {
    const block = m[1];
    const rawTitle = (/<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/s.exec(block)||[])[1]?.trim();
    const title = rawTitle ? decodeXmlEntities(rawTitle) : undefined;
    const link = (/<link>\s*(https?:\/\/[^<]+)\s*<\/link>/s.exec(block)||[])[1]?.trim() ||
                 (/<guid[^>]*>\s*(https?:\/\/[^<]+)\s*<\/guid>/s.exec(block)||[])[1]?.trim();
    const pub = Date.parse((/<pubDate>([^<]+)<\/pubDate>/.exec(block)||[])[1] || '') || 0;
    if (title && link) items.push({ title, link, pub });
  }
  return items;
}

app.get('/api/news', requireAuth, async (req, res) => {
  if (_newsCache && Date.now() - _newsCacheAt < NEWS_TTL) return res.json(_newsCache);
  const getSetting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const feedUrls = (getSetting('news_feed') || 'https://feeds.npr.org/1001/rss.xml')
    .split(',').map(s => s.trim()).filter(Boolean);
  try {
    const results = await Promise.all(feedUrls.map(async url => {
      try {
        const xml = await fetch(url, { headers: { 'User-Agent': 'Kith/1.0' }, signal: AbortSignal.timeout(8000) }).then(r => r.text());
        return parseRSS(xml);
      } catch { return []; }
    }));
    // Newest first across all feeds; drop anything over two days old (dead feeds keep serving old items).
    const flat = results.flat().filter(n => !n.pub || Date.now() - n.pub < 2 * 86400000).sort((x, y) => y.pub - x.pub);
    _newsCache = flat.slice(0, 20);
    _newsCacheAt = Date.now();
    res.json(_newsCache);
  } catch (e) {
    if (_newsCache) return res.json(_newsCache);
    res.status(500).json({ error: e.message });
  }
});

// ── Cron jobs ─────────────────────────────────────────────────────────────────

// Update chore statuses at midnight
cron.schedule('0 0 * * *', updateChoreStatuses, { timezone: getTimezone() });

// Push chore reminders at 8am
cron.schedule('0 8 * * *', async () => {
  updateChoreStatuses();
  const due = db.prepare("SELECT * FROM chores WHERE status IN ('due','overdue') AND done=0").all();
  if (!due.length) return;
  await sendPushToAll({
    title: 'Kith — Chores Due',
    body: `${due.length} chore${due.length > 1 ? 's' : ''} need attention: ${due.map(c => c.name).join(', ')}`,
    tag: 'chores',
  });
}, { timezone: getTimezone() });

// Home care reminders at 9am — consumables, maintenance, pets, vehicles
async function sendHomeReminders() {
  const subs = db.prepare('SELECT * FROM push_subscriptions').all();
  if (!subs.length) return;
  const items = [];
  const consumablesNow = await Promise.all(db.prepare('SELECT * FROM home_consumables').all().map(computeConsumableLive));
  for (const c of consumablesNow) {
    if (c.status === 'overdue' || c.status === 'due_soon')
      items.push(c.ha_entity_id ? `${c.name} (${c.ha_pct}% left)` : c.days_remaining < 0 ? `${c.name} (${Math.abs(c.days_remaining)}d overdue)` : `${c.name} (due soon)`);
  }
  for (const m of db.prepare('SELECT * FROM home_maintenance').all().map(computeMaintenance)) {
    if (m.status === 'overdue') items.push(`${m.name} (overdue)`);
    else if (m.status === 'due_this_month') items.push(`${m.name} (this month)`);
  }
  const petRecs = db.prepare('SELECT pr.*, p.name as pet_name FROM pet_records pr JOIN pets p ON pr.pet_id=p.id').all().map(computePetRecord);
  for (const r of petRecs) {
    if (r.status === 'overdue') items.push(`${r.name} for ${r.pet_name} (overdue)`);
    else if (r.status === 'due_soon' && r.days_remaining <= 14) items.push(`${r.name} for ${r.pet_name} (${r.days_remaining}d)`);
  }
  const svcs = db.prepare(`SELECT vs.*, v.name as vehicle_name FROM vehicle_services vs JOIN vehicles v ON vs.vehicle_id=v.id WHERE vs.next_due_date!='' OR vs.interval_miles>0`).all();
  const getLatestMilesForDigest = db.prepare('SELECT miles FROM vehicle_mileage WHERE vehicle_id=? ORDER BY date DESC, id DESC LIMIT 1');
  for (const raw of svcs) {
    const currentMiles = getLatestMilesForDigest.get(raw.vehicle_id)?.miles || 0;
    const s = computeVehicleServiceStatus(raw, currentMiles);
    if (s.days_remaining === null || s.days_remaining > 14) continue; // preserve the digest's tighter 14-day cutoff
    const suffix = s.due_reason === 'miles'
      ? (s.status === 'overdue' ? `${Math.abs(s.miles_remaining)} mi overdue` : `${s.miles_remaining} mi left`)
      : (s.status === 'overdue' ? `${Math.abs(s.days_remaining)}d overdue` : `${s.days_remaining}d`);
    items.push(`${s.name} — ${s.vehicle_name} (${suffix})`);
  }
  if (!items.length) return;
  await sendPushToAll({
    title: 'Kith — Home Care',
    body: items.slice(0, 5).join(' · ') + (items.length > 5 ? ` +${items.length - 5} more` : ''),
    tag: 'home-reminders',
  });
}
cron.schedule('0 9 * * *', sendHomeReminders, { timezone: getTimezone() });

app.post('/api/reminders/test', requireAdmin, async (req, res) => {
  await sendHomeReminders();
  res.json({ ok: true });
});

// Evening nudge at 6pm for anything still uncompleted
cron.schedule('0 18 * * *', async () => {
  updateChoreStatuses();
  const due = db.prepare("SELECT * FROM chores WHERE status IN ('due','overdue') AND done=0").all();
  if (!due.length) return;
  await sendPushToAll({
    title: 'Kith — Still Pending',
    body: `${due.length} chore${due.length > 1 ? 's' : ''} still need attention: ${due.map(c => c.name).join(', ')}`,
    tag: 'chores-pm',
  });
}, { timezone: getTimezone() });

// Event reminders — check every 15 min, push 30 min before (±2 min window handles late ticks)
cron.schedule('*/15 * * * *', async () => {
  const now  = new Date();
  const soon = new Date(now.getTime() + 30 * 60 * 1000);
  const dateStr = localDate(soon);
  const { hour: soonHour, minute: soonMin } = localHM(soon);
  const targetMin = soonHour * 60 + soonMin;

  const candidates = db.prepare("SELECT * FROM events WHERE date=? AND time != 'All day' AND time != ''").all(dateStr);
  const upcoming = candidates.filter(ev => {
    const m = ev.time.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (!m) return false;
    let h = parseInt(m[1]);
    const min = parseInt(m[2]);
    if (m[3].toUpperCase() === 'PM' && h !== 12) h += 12;
    else if (m[3].toUpperCase() === 'AM' && h === 12) h = 0;
    return Math.abs(h * 60 + min - targetMin) <= 2;
  });
  for (const ev of upcoming) {
    await sendPushToAll({ title: `In 30 min: ${ev.title}`, body: `${ev.time}`, tag: `event-${ev.id}` });
  }
}, { timezone: getTimezone() });

// ICS sync every 6 hours
cron.schedule('0 */6 * * *', async () => {
  const sources = db.prepare('SELECT * FROM ics_sources WHERE enabled=1').all();
  for (const src of sources) {
    try { await syncICSSource(src); } catch (e) { /* skip */ }
  }
}, { timezone: getTimezone() });

cron.schedule('0 */6 * * *', async () => {
  const items = db.prepare("SELECT * FROM wishlist_items WHERE url != '' AND target_price IS NOT NULL").all();
  for (const w of items) {
    try {
      const price = await checkWishlistPrice(w.url);
      recordWishlistCheck(w.id, price);
      if (price != null && price <= w.target_price) {
        await sendPushToAll({ title: 'Kith', body: `${w.name} dropped to $${price} (target $${w.target_price})`, tag: 'wishlist-price' });
      }
    } catch { /* skip */ }
  }
}, { timezone: getTimezone() });

// ── Routes: Countdowns ───────────────────────────────────────────────────────
app.get('/api/countdowns', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM countdowns ORDER BY date').all());
});

app.post('/api/countdowns', requireAuth, (req, res) => {
  const { label, date, emoji = '🎉' } = req.body;
  if (!label?.trim() || !date) return res.status(400).json({ error: 'label and date are required' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  const r = db.prepare('INSERT INTO countdowns (label,date,emoji) VALUES (?,?,?)').run(label.trim(), date, emoji);
  res.json({ id: r.lastInsertRowid, label: label.trim(), date, emoji });
});

app.put('/api/countdowns/:id', requireAuth, (req, res) => {
  const c = db.prepare('SELECT * FROM countdowns WHERE id=?').get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found' });
  const label = req.body?.label?.trim() || c.label;
  const date  = req.body?.date  || c.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  const emoji = req.body?.emoji || c.emoji;
  db.prepare('UPDATE countdowns SET label=?,date=?,emoji=? WHERE id=?').run(label, date, emoji, c.id);
  res.json({ id: c.id, label, date, emoji });
});

app.delete('/api/countdowns/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM countdowns WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ── Routes: Family Members ────────────────────────────────────────────────────
app.get('/api/members/public', (req, res) => {
  res.json(db.prepare('SELECT id, name, color FROM family_members ORDER BY created_at').all());
});

app.get('/api/members', requireAuth, (req, res) => {
  // Never send PIN hashes: a 4-digit PIN cracks offline in minutes.
  res.json(db.prepare('SELECT * FROM family_members ORDER BY created_at').all().map(({ pin_hash, ...m }) => m));
});

app.put('/api/members/:id/pin', requireAdmin, async (req, res) => {
  const { pin } = req.body;
  if (!String(pin || '').match(/^\d{4,8}$/)) return res.status(400).json({ error: 'PIN must be 4–8 digits' });
  const hash = await bcrypt.hash(String(pin), 10);
  db.prepare('UPDATE family_members SET pin_hash=? WHERE id=?').run(hash, Number(req.params.id));
  loginClear(`member:${Number(req.params.id)}`); // admin resetting a PIN also lifts any lockout
  res.json({ ok: true });
});

app.post('/api/members', requireAdmin, (req, res) => {
  const { name, color = '#007AFF', initials } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const init = initials || name.trim().split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
  const r = db.prepare('INSERT INTO family_members (name,color,initials) VALUES (?,?,?)').run(name.trim(), color, init);
  res.json({ id: r.lastInsertRowid, name: name.trim(), color, initials: init });
});

app.delete('/api/members/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  db.transaction(() => {
  db.prepare('DELETE FROM voice_profiles WHERE member_id=?').run(id);
  db.prepare("DELETE FROM events WHERE member_id=? AND source='birthday'").run(id);
  db.prepare('UPDATE events SET member_id=NULL WHERE member_id=?').run(id);
  db.prepare('UPDATE chores SET member_id=NULL WHERE member_id=?').run(id);
  db.prepare('DELETE FROM chore_completions WHERE member_id=?').run(id);
  db.prepare('DELETE FROM reward_redemptions WHERE member_id=?').run(id);
  db.prepare('DELETE FROM member_health WHERE member_id=?').run(id);
  db.prepare('DELETE FROM family_members WHERE id=?').run(id);
  })();
  res.json({ ok: true });
});

app.put('/api/members/:id', requireAdmin, (req, res) => {
  const m = db.prepare('SELECT * FROM family_members WHERE id=?').get(Number(req.params.id));
  if (!m) return res.status(404).json({ error: 'Not found' });
  const name        = req.body?.name?.trim() || m.name;
  const color       = req.body?.color || m.color;
  const birthday    = req.body?.birthday !== undefined ? (req.body.birthday || '') : (m.birthday || '');
  const family_role = req.body?.family_role !== undefined ? (req.body.family_role || 'adult') : (m.family_role || 'adult');
  const initials    = name.split(/\s+/).map(w => w[0] || '').join('').toUpperCase().slice(0, 2) || m.initials;
  db.prepare('UPDATE family_members SET name=?,color=?,initials=?,birthday=?,family_role=? WHERE id=?').run(name, color, initials, birthday, family_role, m.id);
  // Update birthday event
  db.prepare("DELETE FROM events WHERE source='birthday' AND member_id=?").run(m.id);
  if (birthday && /^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
    const [, bMonth, bDay] = birthday.split('-').map(Number);
    const ins = db.prepare('INSERT INTO events (title,date,time,color,source,member_id,calendar,duration,recurring_rule) VALUES (?,?,?,?,?,?,?,?,?)');
    const isLeapYear = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const today = new Date();
    const todayStr = localDate(today);
    const startYear = (localDate(new Date(today.getFullYear(), bMonth - 1, bDay)) < todayStr)
      ? today.getFullYear() + 1
      : today.getFullYear();
    // 50 years, not +2 — no job re-tops these up (see generateOccurrences'
    // comment on the same issue for the general recurring-event path), so
    // a 3-year window meant a birthday would silently stop appearing on
    // the calendar after 3 years with no warning to anyone.
    for (let y = startYear; y <= startYear + 50; y++) {
      const effectiveDay = (bMonth === 2 && bDay === 29 && !isLeapYear(y)) ? 28 : bDay;
      const d = new Date(y, bMonth - 1, effectiveDay);
      ins.run(`${name}'s Birthday`, localDate(d), 'All day', color, 'birthday', m.id, 'kith', '1h', 'Annually');
    }
  }
  const { pin_hash, ...row } = db.prepare('SELECT * FROM family_members WHERE id=?').get(m.id);
  res.json(row);
});

app.put('/api/members/:id/goal', requireAdmin, (req, res) => {
  const { monthly_goal, reward } = req.body || {};
  db.prepare('UPDATE family_members SET monthly_goal=?,reward=? WHERE id=?')
    .run(Number(monthly_goal) || 0, (reward || '').trim(), Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/members/progress', requireAuth, (req, res) => {
  const now = new Date();
  const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  const members = db.prepare('SELECT * FROM family_members ORDER BY created_at').all();
  const rows = db.prepare(
    'SELECT member_id, SUM(points) as points FROM chore_completions WHERE date(completed_at) >= ? GROUP BY member_id'
  ).all(monthStart);
  const ptMap = Object.fromEntries(rows.map(r => [r.member_id, r.points]));
  res.json(members.map(m => ({
    id: m.id, name: m.name, color: m.color, initials: m.initials,
    monthly_goal: m.monthly_goal || 0,
    reward: m.reward || '',
    points: ptMap[m.id] || 0,
  })));
});

// ── Routes: Household Goals ───────────────────────────────────────────────────
app.get('/api/goals', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM household_goals ORDER BY created_at').all());
});

app.post('/api/goals', requireAdmin, (req, res) => {
  const { name, description='', progress_type='percent', progress_current=0, progress_target=100, unit='', deadline='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const target = Number(progress_target) || 100;
  const r = db.prepare(
    'INSERT INTO household_goals (name,description,progress_type,progress_current,progress_target,unit,deadline) VALUES (?,?,?,?,?,?,?)'
  ).run(name.trim(), (description||'').trim(), progress_type||'percent', Number(progress_current)||0, target, (unit||'').trim(), deadline||'');
  res.json(db.prepare('SELECT * FROM household_goals WHERE id=?').get(r.lastInsertRowid));
});

app.put('/api/goals/:id', requireAdmin, (req, res) => {
  const g = db.prepare('SELECT * FROM household_goals WHERE id=?').get(req.params.id);
  if (!g) return res.status(404).json({ error: 'Not found' });
  const { name, description, progress_type, progress_current, progress_target, unit, deadline } = req.body || {};
  db.prepare(
    'UPDATE household_goals SET name=?,description=?,progress_type=?,progress_current=?,progress_target=?,unit=?,deadline=? WHERE id=?'
  ).run(
    (name ?? g.name).trim(),
    ((description ?? g.description) || '').trim(),
    progress_type ?? g.progress_type,
    Number(progress_current ?? g.progress_current) || 0,
    Number(progress_target ?? g.progress_target) || 100,
    ((unit ?? g.unit) || '').trim(),
    deadline ?? g.deadline,
    req.params.id
  );
  res.json(db.prepare('SELECT * FROM household_goals WHERE id=?').get(req.params.id));
});

app.delete('/api/goals/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM household_goals WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── Routes: Notes ─────────────────────────────────────────────────────────────
app.get('/api/notes', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM notes ORDER BY pinned DESC, created_at DESC').all());
});

app.post('/api/notes', requireAdmin, (req, res) => {
  const { title, content='', color='#FAFAF5', pinned=0 } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'title is required' });
  const r = db.prepare('INSERT INTO notes (title,content,color,pinned) VALUES (?,?,?,?)').run(title.trim(), content, color, pinned?1:0);
  res.json(db.prepare('SELECT * FROM notes WHERE id=?').get(r.lastInsertRowid));
});

app.put('/api/notes/:id', requireAdmin, (req, res) => {
  const n = db.prepare('SELECT * FROM notes WHERE id=?').get(req.params.id);
  if (!n) return res.status(404).json({ error: 'Not found' });
  const { title, content, color, pinned } = req.body || {};
  db.prepare('UPDATE notes SET title=?,content=?,color=?,pinned=? WHERE id=?')
    .run(
      (title ?? n.title).trim(),
      content ?? n.content,
      color ?? n.color,
      pinned != null ? (pinned ? 1 : 0) : n.pinned,
      req.params.id
    );
  res.json(db.prepare('SELECT * FROM notes WHERE id=?').get(req.params.id));
});

app.delete('/api/notes/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM notes WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── Routes: Polls ─────────────────────────────────────────────────────────────
app.get('/api/polls', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM polls ORDER BY created_at DESC').all().map(p => {
    try { return { ...p, options: JSON.parse(p.options), votes: JSON.parse(p.votes || '{}') }; }
    catch { return { ...p, options: [], votes: {} }; }
  }));
});

app.post('/api/polls', requireAdmin, (req, res) => {
  const { question, options } = req.body || {};
  if (!question?.trim() || !Array.isArray(options) || options.filter(o=>o?.trim()).length < 2)
    return res.status(400).json({ error: 'question and at least 2 options required' });
  const opts = options.filter(o => o?.trim()).map(o => o.trim());
  const r = db.prepare('INSERT INTO polls (question,options,votes) VALUES (?,?,?)').run(question.trim(), JSON.stringify(opts), '{}');
  const p = db.prepare('SELECT * FROM polls WHERE id=?').get(r.lastInsertRowid);
  res.json({ ...p, options: JSON.parse(p.options), votes: {} });
});

app.post('/api/polls/:id/vote', requireAuth, (req, res) => {
  const { option } = req.body || {};
  const voterId = String(req.user.sub);
  const votes = db.transaction(() => {
    const p = db.prepare('SELECT * FROM polls WHERE id=?').get(req.params.id);
    if (!p) return null;
    if (db.prepare('SELECT 1 FROM poll_votes WHERE poll_id=? AND voter_id=?').get(p.id, voterId)) return 'duplicate';
    let options, votes;
    try { options = JSON.parse(p.options); } catch { return 'corrupt'; }
    try { votes = JSON.parse(p.votes || '{}'); } catch { votes = {}; }
    if (typeof option !== 'number' || option < 0 || option >= options.length) return 'invalid';
    votes[option] = (votes[option] || 0) + 1;
    db.prepare('UPDATE polls SET votes=? WHERE id=?').run(JSON.stringify(votes), p.id);
    db.prepare('INSERT INTO poll_votes (poll_id, voter_id) VALUES (?,?)').run(p.id, voterId);
    return votes;
  })();
  if (votes === null) return res.status(404).json({ error: 'Not found' });
  if (votes === 'duplicate') return res.status(409).json({ error: 'Already voted' });
  if (votes === 'corrupt') return res.status(500).json({ error: 'Corrupt poll data' });
  if (votes === 'invalid') return res.status(400).json({ error: 'Invalid option index' });
  res.json({ votes });
});

app.delete('/api/polls/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM polls WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ── SSE stream endpoint ───────────────────────────────────────────────────────
// EventSource can't send headers, so the token is passed as ?token= query param
app.get('/api/events/stream', (req, res) => {
  const token = req.query.token || (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).end();
  try { verifyLogin(token); }
  catch { return res.status(401).end(); }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  _sseClients.add(res);
  const cleanup = () => { clearInterval(hb); _sseClients.delete(res); };
  // Heartbeat every 25s — cleans up on failed write (handles abrupt disconnects)
  const hb = setInterval(() => {
    try { res.write(':ping\n\n'); }
    catch { cleanup(); }
  }, 25000);
  req.on('close', cleanup);
  res.socket?.on('error', cleanup);
});

// ── Routes: Home Assistant webhook ───────────────────────────────────────────
app.post('/api/webhook/ha', (req, res) => {
  const secret = db.prepare("SELECT value FROM settings WHERE key='ha_webhook_secret'").get()?.value;
  const provided = req.headers['x-ha-secret'] || req.query.secret;
  if (!secret || !safeCompare(provided || '', secret)) return res.status(401).json({ error: 'Unauthorized' });
  const { title, message='', icon='🏠' } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'title is required' });
  // Auto-clean events older than 24h
  db.prepare("DELETE FROM ha_events WHERE created_at < datetime('now','-24 hours')").run();
  const r = db.prepare('INSERT INTO ha_events (title,message,icon) VALUES (?,?,?)').run(title.trim(), message, icon);
  // Push to all connected browsers immediately
  broadcastSSE('activity', {
    id: r.lastInsertRowid, title: title.trim(), message, icon, source: 'ha',
    created_at: new Date().toISOString(),
  });
  res.json({ ok: true, id: r.lastInsertRowid });
});

app.get('/api/ha/events', requireAuth, (req, res) => {
  db.prepare("DELETE FROM ha_events WHERE created_at < datetime('now','-24 hours')").run();
  res.json(db.prepare("SELECT * FROM ha_events ORDER BY created_at DESC LIMIT 10").all());
});

app.get('/api/ha/secret', requireAdmin, (req, res) => {
  const secret = db.prepare("SELECT value FROM settings WHERE key='ha_webhook_secret'").get()?.value || '';
  res.json({ secret });
});

app.put('/api/settings/smart-home', requireAdmin, (req, res) => {
  const { ha_url, ha_token, homey_url, homey_token } = req.body || {};
  const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  if (ha_url !== undefined) upd.run('ha_url', String(ha_url));
  if (ha_token !== undefined && ha_token !== '') upd.run('ha_token', String(ha_token));
  if (homey_url !== undefined) upd.run('homey_url', String(homey_url));
  if (homey_token !== undefined && homey_token !== '') upd.run('homey_token', String(homey_token));
  // ADV-007: clear presence/thermostat caches when credentials change
  if (homey_url !== undefined || homey_token !== undefined) {
    delete _wCache['who_home'];
    delete _wCache['thermostat'];
  }
  // Reconnect real-time clients when credentials change
  if (ha_url !== undefined || ha_token !== undefined) haWsRestart();
  if (homey_url !== undefined || homey_token !== undefined) setTimeout(homeySocketConnect, 500);
  res.json({ ok: true });
});

app.get('/api/ha/smart-home-status', requireAdmin, (req, res) => {
  const get = k => db.prepare(`SELECT value FROM settings WHERE key=?`).get(k)?.value || '';
  res.json({
    ha: { url: get('ha_url'), hasToken: !!get('ha_token') },
    homey: { url: get('homey_url'), hasToken: !!get('homey_token') },
  });
});

// ── Voice timer — live state for the Display Mode ticker ────────────────────
app.get('/api/ha/timer', requireAuth, async (req, res) => {
  const get = k => db.prepare(`SELECT value FROM settings WHERE key=?`).get(k)?.value;
  const haUrl = get('ha_url'); const haToken = get('ha_token');
  if (!haUrl || !haToken) return res.json({ active: false });
  try {
    const base = haUrl.replace(/\/$/, '');
    const r = await fetch(`${base}/api/states/timer.voice_timer`, {
      headers: { 'Authorization': `Bearer ${haToken}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return res.json({ active: false });
    const s = await r.json();
    if (s.state !== 'active' && s.state !== 'paused') return res.json({ active: false });
    res.json({ active: true, paused: s.state === 'paused', finishes_at: s.attributes?.finishes_at || null, remaining: s.attributes?.remaining || null });
  } catch {
    res.json({ active: false });
  }
});

// ── HA entity discovery — finds Moen/Flo and UniFi entities ─────────────────
app.post('/api/ha/discover', requireAdmin, async (req, res) => {
  const get = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const haUrl = (req.body?.ha_url || get('ha_url')).replace(/\/$/, '');
  const haToken = req.body?.ha_token || get('ha_token');
  if (!haUrl || !haToken) return res.status(400).json({ error: 'HA URL and token required' });

  let states;
  try {
    const r = await fetch(`${haUrl}/api/states`, {
      headers: { 'Authorization': `Bearer ${haToken}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      return res.status(400).json({ error: `HA returned ${r.status}: ${body.slice(0, 200)}` });
    }
    states = await r.json();
  } catch (e) {
    return res.status(400).json({ error: `Could not reach HA: ${e.message}` });
  }
  if (!Array.isArray(states)) return res.status(400).json({ error: 'Unexpected HA response format' });

  // Score and filter states for Moen/Flo
  const isMoen = s => /flo|moen/i.test(s.entity_id);
  const moenAll = states.filter(isMoen).map(s => ({
    entity_id: s.entity_id,
    state: s.state,
    unit: s.attributes?.unit_of_measurement || '',
    friendly_name: s.attributes?.friendly_name || s.entity_id,
  }));

  // Auto-map Moen entities by keyword
  const moenFind = (patterns) => moenAll.find(s =>
    patterns.some(p => s.entity_id.toLowerCase().includes(p))
  )?.entity_id || '';

  const moenMap = {
    flow:     moenFind(['flow_rate', 'current_flow']),
    pressure: moenFind(['pressure']),
    daily:    moenFind(['daily', 'consumption', 'usage', 'today']),
    mode:     moenFind(['mode', 'monitoring']),
    alert:    moenFind(['alert', 'leak', 'detector']),
  };

  // All entities for manual mapping — exclude meta/internal HA domains
  const SKIP_DOMAINS = new Set(['automation','script','scene','group','zone','input_boolean',
    'input_select','conversation','tts','media_player','camera','weather']);
  const allSensors = states
    .filter(s => {
      const domain = s.entity_id.split('.')[0];
      return !SKIP_DOMAINS.has(domain);
    })
    .map(s => ({
      entity_id: s.entity_id,
      state: s.state,
      unit: s.attributes?.unit_of_measurement || '',
      friendly_name: s.attributes?.friendly_name || s.entity_id,
    }))
    .sort((a, b) => {
      // sensor.*/binary_sensor.* float to top
      const aS = a.entity_id.startsWith('sensor.') || a.entity_id.startsWith('binary_sensor.');
      const bS = b.entity_id.startsWith('sensor.') || b.entity_id.startsWith('binary_sensor.');
      if (aS !== bS) return aS ? -1 : 1;
      return a.entity_id.localeCompare(b.entity_id);
    })
    .slice(0, 400);

  // Auto-detect likely UniFi entities for pre-selection
  const unifiLikely = allSensors.filter(s =>
    /unifi/i.test(s.entity_id) ||
    /unifi/i.test(s.friendly_name) ||
    s.entity_id.endsWith('_clients') ||
    (s.entity_id.endsWith('_rx') && ['Mbit/s','Mbps','kbps','KB/s','MB/s'].includes(s.unit)) ||
    (s.entity_id.endsWith('_tx') && ['Mbit/s','Mbps','kbps','KB/s','MB/s'].includes(s.unit))
  );

  const unifiFind = (patterns) => unifiLikely.find(s =>
    patterns.some(p => s.entity_id.toLowerCase().includes(p))
  )?.entity_id || '';

  const unifiMap = {
    clients: unifiFind(['_clients', 'clients']),
    rx:      unifiFind(['_rx', '_download', '_down']),
    tx:      unifiFind(['_tx', '_upload', '_up']),
  };

  const persons = states
    .filter(s => s.entity_id.startsWith('person.'))
    .map(s => ({
      entity_id: s.entity_id,
      state: s.state,
      friendly_name: s.attributes?.friendly_name || s.entity_id.replace('person.', ''),
    }));

  const climates = states
    .filter(s => s.entity_id.startsWith('climate.'))
    .map(s => ({
      entity_id: s.entity_id,
      state: s.state,
      current_temp: s.attributes?.current_temperature ?? null,
      friendly_name: s.attributes?.friendly_name || s.entity_id.replace('climate.', ''),
    }));

  const mediaPlayers = states
    .filter(s => s.entity_id.startsWith('media_player.'))
    .map(s => ({
      entity_id: s.entity_id,
      state: s.state,
      friendly_name: s.attributes?.friendly_name || s.entity_id.replace('media_player.', ''),
    }));

  // Auto-save Spotify media player if found and not already configured
  const existingMedia = get('ha_media_entity');
  const spotifyPlayer = mediaPlayers.find(p => p.entity_id.includes('spotify'));
  const autoMediaEntity = spotifyPlayer?.entity_id || (mediaPlayers.length === 1 ? mediaPlayers[0].entity_id : '');
  if (autoMediaEntity && !existingMedia) {
    db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('ha_media_entity', autoMediaEntity);
    _lastfmCache = null; _lastfmCacheAt = 0; _haWsTrackedCache = null;
  }

  res.json({ ok: true, moen: { all: moenAll, map: moenMap }, unifi: { all: unifiLikely, map: unifiMap }, allSensors, persons, climates, mediaPlayers, ha_media_entity: get('ha_media_entity') });
});

// ── Homey device discovery — finds presence and thermostat devices ─────────
app.post('/api/homey/discover', requireAdmin, async (req, res) => {
  const get = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const homeyUrl = (req.body?.homey_url || get('homey_url')).replace(/\/$/, '');
  const homeyToken = req.body?.homey_token || get('homey_token');
  if (!homeyUrl || !homeyToken) return res.status(400).json({ error: 'Homey URL and token required' });

  let raw;
  try {
    const r = await fetch(`${homeyUrl}/api/manager/devices/device/`, {
      headers: { 'Authorization': `Bearer ${homeyToken}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      return res.status(400).json({ error: `Homey ${r.status}: ${body.slice(0, 200)}` });
    }
    raw = await r.json();
  } catch (e) {
    const detail = e.cause?.message || e.cause?.code || '';
    return res.status(400).json({ error: `Could not reach Homey: ${e.message}${detail ? ` (${detail})` : ''}` });
  }

  // ADV-001/005 fix: use 'result' in check so {result:null} correctly signals missing/scope error
  const devicesData = (raw && typeof raw === 'object' && 'result' in raw) ? raw.result : raw;
  if (!devicesData) {
    return res.status(400).json({ error: 'Homey returned empty device list — check your token has the devices scope (homey.device:read)' });
  }

  // F6 fix: when response is a map keyed by device ID, inject the key as `id` if missing
  const devices = Array.isArray(devicesData)
    ? devicesData
    : Object.entries(devicesData).map(([key, d]) => ({ ...d, id: d.id || key }));

  // Fetch Homey users — presence/who's home is tracked here, not in device capabilities
  let users = [];
  try {
    const ur = await fetch(`${homeyUrl}/api/manager/users/user/`, {
      headers: { 'Authorization': `Bearer ${homeyToken}` },
      signal: AbortSignal.timeout(10000),
    });
    if (ur.ok) {
      const urRaw = await ur.json();
      const usersData = (urRaw && typeof urRaw === 'object' && 'result' in urRaw) ? urRaw.result : urRaw;
      if (usersData && typeof usersData === 'object') {
        const usersArr = Array.isArray(usersData)
          ? usersData
          : Object.entries(usersData).map(([key, u]) => ({ ...u, id: u.id || key }));
        users = usersArr.map(u => ({ id: u.id, name: u.name || u.id, present: u.present ?? null }));
      }
    }
  } catch (_) { /* non-fatal — proceed without users */ }

  const thermostats = devices
    .filter(d => Array.isArray(d.capabilities) && d.capabilities.includes('measure_temperature'))
    .map(d => ({
      id: d.id,
      name: d.name || d.id,
      current_temp: d.capabilitiesObj?.measure_temperature?.value ?? null,
      target_temp:  d.capabilitiesObj?.target_temperature?.value ?? null,
    }));

  const allDevices = devices.map(d => ({
    id: d.id,
    name: d.name || d.id,
    zone: d.zoneName || '',
    capabilities: (d.capabilities || []).slice(0, 8), // cap for readability
  }));

  res.json({ ok: true, users, thermostats, allDevices });
});

app.get('/api/ha/pull', requireAuth, async (req, res) => {
  const get = k => db.prepare(`SELECT value FROM settings WHERE key=?`).get(k)?.value;
  const haUrl = get('ha_url'); const haToken = get('ha_token');
  const homeyUrl = get('homey_url'); const homeyToken = get('homey_token');

  const fetchHA = async () => {
    if (!haUrl || !haToken) return [];
    const base = haUrl.replace(/\/$/, '');
    const hdrs = { 'Authorization': `Bearer ${haToken}`, 'Content-Type': 'application/json' };
    // Only pull persistent notifications — these have human-authored titles and messages
    const states = await fetch(`${base}/api/states`, { headers: hdrs, signal: AbortSignal.timeout(6000) }).then(r => r.json()).catch(() => []);
    return (Array.isArray(states) ? states : [])
      .filter(s => s.entity_id?.startsWith('persistent_notification.') && s.state !== 'dismissed')
      .map(s => ({ title: s.attributes?.title || s.entity_id.replace('persistent_notification.', ''), message: s.attributes?.message || '', icon: '🏠', source: 'ha', created_at: s.last_changed || new Date().toISOString() }));
  };

  const fetchHomey = async () => {
    if (!homeyUrl || !homeyToken) return [];
    const base = homeyUrl.replace(/\/$/, '');
    const hdrs = { 'Authorization': `Bearer ${homeyToken}` };
    const unwrap = r => (r && typeof r === 'object' && 'result' in r) ? r.result : r;

    // Timeline — flow execution history with notification messages
    const tlRaw = await fetch(`${base}/api/manager/notifications/notification/`, { headers: hdrs, signal: AbortSignal.timeout(6000) }).then(r => r.json()).catch(() => null);
    const tlData = unwrap(tlRaw);
    if (tlData && Object.keys(tlData).length) console.log('[homey/timeline] sample entry:', JSON.stringify(Object.values(tlData)[0] ?? {}).slice(0, 300));
    const timeline = tlData && typeof tlData === 'object'
      ? Object.values(tlData).map(n => {
          // dateCreated may be Unix seconds or ms — normalize to ISO string
          let created_at = new Date().toISOString();
          if (n.dateCreated) {
            const num = Number(n.dateCreated);
            if (!isNaN(num)) {
              // Unix seconds if < 1e10, ms if >= 1e10
              created_at = new Date(num < 1e10 ? num * 1000 : num).toISOString();
            } else {
              created_at = n.dateCreated;
            }
          }
          return { title: n.title || n.excerpt || 'Homey', message: n.excerpt || '', icon: '🏡', source: 'homey', created_at };
        })
      : [];

    return timeline.slice(0, 15);
  };

  try {
    const [haEvents, homeyEvents] = await Promise.all([fetchHA().catch(()=>[]), fetchHomey().catch(()=>[])]);
    // Homey first — timeline entries are human-readable flow notifications
    const merged = [...homeyEvents, ...haEvents].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 10);
    res.json(merged);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ── Routes: Quick Actions ─────────────────────────────────────────────────────
app.get('/api/quick-actions', requireAuth, (req, res) => {
  const raw = db.prepare("SELECT value FROM settings WHERE key='quick_actions'").get()?.value;
  try { res.json(JSON.parse(raw || '[]')); } catch { res.json([]); }
});

app.put('/api/quick-actions', requireAdmin, (req, res) => {
  const { actions } = req.body || {};
  if (!Array.isArray(actions)) return res.status(400).json({ error: 'actions must be an array' });
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('quick_actions',?)").run(JSON.stringify(actions));
  res.json({ ok: true });
});

app.post('/api/quick-actions/trigger', requireAdmin, async (req, res) => {
  const { id } = req.body || {};
  const raw = db.prepare("SELECT value FROM settings WHERE key='quick_actions'").get()?.value;
  let actions; try { actions = JSON.parse(raw || '[]'); } catch { actions = []; }
  const action = actions.find(a => a.id === id);
  if (!action) return res.status(404).json({ error: 'Action not found' });
  // Block non-https URLs and RFC-1918 / link-local / loopback targets
  if (!/^https?:\/\//i.test(action.url)) return res.status(400).json({ error: 'Action URL must use http(s)' });
  try { new URL(action.url); } catch { return res.status(400).json({ error: 'Invalid action URL' }); }
  const _u = new URL(action.url);
  const _h = _u.hostname.toLowerCase();
  const _isPrivate =
    /^(localhost|127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|0\.0\.0\.0|::1$|::ffff:|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:)/.test(_h) ||
    /^0x[0-9a-f]+$/i.test(_h) ||   // hex encoded
    /^0[0-7]+\./.test(_h) ||        // octal encoded
    /^\d{8,10}$/.test(_h);          // decimal encoded IPv4
  if (_isPrivate) {
    return res.status(400).json({ error: 'Action URL must not target private/loopback addresses' });
  }
  try {
    let extraHeaders = {};
    try { extraHeaders = JSON.parse(action.headers || '{}'); } catch {}
    const opts = {
      method: action.method || 'POST',
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
    };
    if (action.body && action.method !== 'GET') opts.body = action.body;
    const r = await fetch(action.url, { ...opts, signal: AbortSignal.timeout(8000) });
    res.json({ ok: r.ok, status: r.status });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ── Routes: Widgets ───────────────────────────────────────────────────────────
const _wCache = {};
const _wErrors = {};
const _wInflight = {};
// Soft-invalidate: force a refetch next call while preserving stale data as fallback
function _wInvalidate(key) { if (_wCache[key]) _wCache[key].at = 0; }
async function _wFetch(key, ttlMs, fn) {
  if (_wCache[key] && Date.now() - _wCache[key].at < ttlMs) return _wCache[key].data;
  if (_wInflight[key]) return _wInflight[key];
  _wInflight[key] = (async () => {
    try {
      const data = await fn();
      if (data !== null && data !== undefined) {
        _wCache[key] = { data, at: Date.now() }; delete _wErrors[key];
      } else {
        // Cache null with a short TTL (60s) to avoid hammering APIs on misconfigured widgets
        _wCache[key] = { data: null, at: Date.now() - ttlMs + 60000 };
      }
      return data;
    } catch(e) {
      _wErrors[key] = e?.message || String(e);
      console.error(`[widget:${key}]`, e?.message || e);
      return _wCache[key]?.data ?? null;
    } finally {
      delete _wInflight[key];
    }
  })();
  return _wInflight[key];
}
const gs = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';

app.get('/api/widgets/data', requireAuth, async (req, res) => {
  const result = {};
  const p = [];

  if (gs('widget_quote_enabled') === '1')
    p.push(_wFetch(`quote:${localDate()}`, 86400000, async () => {
      // Check DB first so the quote survives server restarts within the same calendar day
      const storedDate = db.prepare("SELECT value FROM settings WHERE key='_quote_date'").get()?.value;
      const storedJson = db.prepare("SELECT value FROM settings WHERE key='_quote_data'").get()?.value;
      if (storedDate === localDate() && storedJson) { try { return JSON.parse(storedJson); } catch {} }
      const r = await fetch('https://zenquotes.io/api/random', { signal: AbortSignal.timeout(6000) });
      const d = await r.json();
      const quote = { text: d[0].q, author: d[0].a };
      db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('_quote_date', localDate());
      db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('_quote_data', JSON.stringify(quote));
      return quote;
    }).then(d => { if (d) result.quote = d; }));

  const tickers = gs('widget_stocks_tickers');
  if (tickers)
    p.push(_wFetch(`stocks:${tickers}`, 300000, async () => {
      // Stooq: free, no key, one request per symbol
      const syms = tickers.split(',').map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, 5);
      const results = (await Promise.all(syms.map(async sym => {
        try {
          const r = await fetch(`https://stooq.com/q/l/?s=${sym.toLowerCase()}.us&f=sd2t2ohlcv&h&e=json`, { signal: AbortSignal.timeout(6000) });
          if (!r.ok) return null;
          const d = await r.json();
          const s = d.symbols?.[0];
          if (!s?.close) return null;
          const change = s.open ? (((s.close - s.open) / s.open) * 100).toFixed(2) : '0.00';
          return { ticker: sym, price: s.close.toFixed(2), change };
        } catch { return null; }
      }))).filter(Boolean);
      return results.length ? results : null;
    }).then(d => { if (d?.length) result.stocks = d; }));

  if (gs('widget_producthunt_enabled') === '1')
    p.push(_wFetch('producthunt', 3600000, async () => {
      const r = await fetch('https://www.producthunt.com/feed', { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return null;
      const text = await r.text();
      // Product Hunt uses Atom format (<entry> not <item>)
      return [...text.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, 5).map(m => ({
        title: (m[1].match(/<title>(.*?)<\/title>/)?.[1] || '').trim(),
        tagline: (m[1].match(/<content[^>]*>([\s\S]*?)<\/content>/)?.[1] || '')
          .replace(/&lt;[^&]*?&gt;/g, '').replace(/&amp;/g, '&')
          .split('\n').map(l => l.trim()).filter(l => l && l !== 'Discuss')[0]?.slice(0, 80) || '',
      })).filter(i => i.title);
    }).then(d => { if (d?.length) result.producthunt = d; }));

  const ghUser = gs('widget_github_username');
  if (ghUser)
    p.push(_wFetch(`github:${ghUser}`, 3600000, async () => {
      const r = await fetch(`https://github-contributions-api.jogruber.de/v4/${ghUser}?y=last`, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) return null;
      const d = await r.json();
      const days = (d.contributions || []).slice(-30);
      if (!days.length) return null;
      return { username: ghUser, days: days.map(c => c.count), total: days.reduce((s, c) => s + c.count, 0) };
    }).then(d => { if (d) result.github = d; }));

  const subRaw = gs('widget_reddit_subreddit');
  const sub = subRaw.split(',').map(s => s.trim().replace(/^r\//i, '')).filter(Boolean).join('+');
  const subLabel = subRaw.split(',').map(s => s.trim().replace(/^r\//i, '')).filter(Boolean).join(', ');
  if (sub)
    p.push(_wFetch(`reddit:${sub}`, 600000, async () => {
      const r = await fetch(`https://www.reddit.com/r/${sub}/hot.json?limit=8`, { headers: { 'User-Agent': 'kith-dashboard/1.0' }, signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      return { sub: subLabel, posts: (d.data?.children || []).slice(0, 6).map(c => ({ title: c.data.title, score: c.data.score, sub: c.data.subreddit })) };
    }).then(d => { if (d?.posts?.length) result.reddit = d; }));

  const beehiivKey = gs('beehiiv_api_key');
  if (beehiivKey)
    p.push(_wFetch('beehiiv', 3600000, async () => {
      const pr = await fetch('https://api.beehiiv.com/v2/publications', { headers: { 'Authorization': `Bearer ${beehiivKey}` }, signal: AbortSignal.timeout(8000) });
      const pd = await pr.json();
      const pub = pd.data?.[0]; if (!pub) return null;
      const r = await fetch(`https://api.beehiiv.com/v2/publications/${pub.id}`, { headers: { 'Authorization': `Bearer ${beehiivKey}` }, signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      const subscribers = d.data?.stats?.total_active_subscriptions;
      if (typeof subscribers !== 'number') return null;
      return { name: d.data?.name, subscribers };
    }).then(d => { if (d) result.beehiiv = d; }));

  const ytKey = gs('youtube_api_key');
  const ytHandle = gs('widget_youtube_handle');
  if (ytKey && ytHandle) {
    const handle = ytHandle.startsWith('@') ? ytHandle : `@${ytHandle}`;
    p.push(_wFetch(`youtube:${handle}`, 3600000, async () => {
      const r = await fetch(`https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&forHandle=${encodeURIComponent(handle)}&key=${ytKey}`, { signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      const ch = d.items?.[0]; if (!ch) return null;
      return { name: ch.snippet?.title, subscribers: parseInt(ch.statistics?.subscriberCount || 0), views: parseInt(ch.statistics?.viewCount || 0) };
    }).then(d => { if (d) result.youtube = d; }));
  }

  const etsyKey = gs('etsy_api_key');
  const etsyShop = gs('widget_etsy_shop');
  if (etsyKey && etsyShop)
    p.push(_wFetch(`etsy:${etsyShop}`, 3600000, async () => {
      const r = await fetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop}`, { headers: { 'x-api-key': etsyKey }, signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      if (!d.shop_name) return null;
      return { name: d.shop_name, sales: d.transaction_sold_count ?? 0, listings: d.listing_active_count ?? 0 };
    }).then(d => { if (d) result.etsy = d; }));

  const aviationKey = gs('aviationstack_api_key');
  const flightNum = gs('widget_flight_number').toUpperCase().replace(/\s/g, '');
  if (aviationKey && flightNum)
    p.push(_wFetch(`flight:${flightNum}`, 120000, async () => {
      const r = await fetch(`https://api.aviationstack.com/v1/flights?access_key=${aviationKey}&flight_iata=${flightNum}&limit=1`, { signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      const f = d.data?.[0]; if (!f) return null;
      return {
        flight:    f.flight?.iata,
        airline:   f.airline?.name,
        status:    f.flight_status,
        dep_iata:  f.departure?.iata,
        dep_city:  f.departure?.airport,
        dep_sched: f.departure?.scheduled?.slice(11, 16),
        dep_actual:f.departure?.actual?.slice(11, 16) || f.departure?.estimated?.slice(11, 16),
        arr_iata:  f.arrival?.iata,
        arr_city:  f.arrival?.airport,
        arr_sched: f.arrival?.scheduled?.slice(11, 16),
        arr_actual:f.arrival?.actual?.slice(11, 16) || f.arrival?.estimated?.slice(11, 16),
      };
    }).then(d => { if (d) result.flight = d; }));

  const kumaUrl = gs('uptime_kuma_url');
  const kumaSlug = gs('uptime_kuma_slug');
  const uptimeUrls = gs('widget_uptime_urls');
  if (kumaUrl && kumaSlug)
    p.push(_wFetch(`kuma:${kumaUrl}:${kumaSlug}`, 60000, async () => {
      const base = kumaUrl.replace(/\/$/, '');
      const [pageRes, hbRes] = await Promise.all([
        fetch(`${base}/api/status-page/${kumaSlug}`, { signal: AbortSignal.timeout(8000) }),
        fetch(`${base}/api/status-page/heartbeat/${kumaSlug}`, { signal: AbortSignal.timeout(8000) }),
      ]);
      if (!pageRes.ok || !hbRes.ok) return null;
      const [page, hb] = await Promise.all([pageRes.json(), hbRes.json()]);
      const monitors = (page.publicGroupList || []).flatMap(g => g.monitorList || []);
      if (!monitors.length) return null;
      return monitors.map(m => {
        const beats = hb.heartbeatList?.[String(m.id)] || [];
        const latest = beats[beats.length - 1];
        const uptime = hb.uptimeList?.[`${m.id}_24`] ?? null;
        // Down with under 5% uptime over 24h = down for about a day: known, not news.
        const ok = latest?.status === 1;
        return { name: m.name, ok, ms: latest?.ping ?? null, uptime, long_down: !ok && uptime != null && uptime < 0.05 };
      });
    }).then(d => { if (d?.length) result.uptime = d; }));
  else if (uptimeUrls)
    p.push(_wFetch(`uptime:${uptimeUrls}`, 60000, async () => {
      const urls = uptimeUrls.split(',').map(s => s.trim()).filter(Boolean);
      const checks = await Promise.all(urls.map(async raw => {
        const [labelPart, ...rest] = raw.split('|');
        const hasLabel = rest.length > 0;
        const url = hasLabel ? rest.join('|').trim() : raw;
        const urlFull = /^https?:\/\//.test(url) ? url : `https://${url}`;
        let name = hasLabel ? labelPart.trim() : url;
        if (!hasLabel) { try { name = new URL(urlFull).hostname.replace(/^www\./, ''); } catch {} }
        const start = Date.now();
        try {
          const r = await fetch(urlFull, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
          return { name, ok: r.status < 500, ms: Date.now() - start };
        } catch {
          return { name, ok: false, ms: null };
        }
      }));
      return checks.length ? checks : null;
    }).then(d => { if (d?.length) result.uptime = d; }));

  const nextdnsKey = gs('nextdns_api_key');
  const nextdnsProfile = gs('nextdns_profile_id');
  if (!nextdnsKey || !nextdnsProfile) {
    // skip silently — nextdns is optional
  }
  if (nextdnsKey && nextdnsProfile)
    p.push(_wFetch(`nextdns:${nextdnsProfile}`, 300000, async () => {
      const headers = { 'X-Api-Key': nextdnsKey };
      const r = await fetch(`https://api.nextdns.io/profiles/${nextdnsProfile}/analytics/status?from=-24h`, { headers, signal: AbortSignal.timeout(8000) });
      if (!r.ok) {
        console.error(`[nextdns] API error ${r.status} for profile ${nextdnsProfile}`);
        return null;
      }
      const d = await r.json();
      const rows = d.data;
      if (!Array.isArray(rows)) {
        console.error('[nextdns] unexpected response shape:', JSON.stringify(d).slice(0, 200));
        return null;
      }
      const total = rows.reduce((s, x) => s + (x.queries || 0), 0);
      const blocked = rows.find(x => x.status === 'blocked')?.queries ?? 0;
      console.log(`[nextdns] profile=${nextdnsProfile} total=${total} blocked=${blocked}`);
      if (!total) return null;
      return { total, blocked, pct: Math.round((blocked / total) * 100) };
    }).then(d => { if (d) result.nextdns = d; }));

  const beszelUrl = gs('beszel_url');
  const beszelUser = gs('beszel_user');
  const beszelPass = gs('beszel_pass');
  if (beszelUrl && beszelUser && beszelPass)
    p.push(_wFetch(`beszel:${beszelUrl}`, 60000, async () => {
      const base = beszelUrl.replace(/\/$/, '');
      const authR = await fetch(`${base}/api/collections/users/auth-with-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity: beszelUser, password: beszelPass }),
        signal: AbortSignal.timeout(8000),
      });
      if (!authR.ok) return null;
      const { token } = await authR.json();
      const sysR = await fetch(`${base}/api/collections/systems/records?perPage=50&sort=name`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!sysR.ok) return null;
      const { items: systems } = await sysR.json();
      if (!systems?.length) return null;
      const servers = await Promise.all(systems.map(async sys => {
        try {
          const filter = encodeURIComponent(`system='${sys.id}'`);
          const statsR = await fetch(
            `${base}/api/collections/system_stats/records?filter=${filter}&sort=-created&perPage=1`,
            { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) }
          );
          const statsBody = statsR.ok ? await statsR.json() : {};
          if (!statsR.ok) console.error(`[beszel] ${sys.name} stats HTTP ${statsR.status}`);
          else console.log(`[beszel] ${sys.name} stats keys:`, JSON.stringify(Object.keys(statsBody.items?.[0]?.stats || {})), 'sample:', JSON.stringify(statsBody.items?.[0]?.stats)?.slice(0, 150));
          const s = statsBody.items?.[0]?.stats || {};
          // s.t is a map[string]float64 — prefer any key with "cpu" in it, else average all
          let temp = null;
          if (s.t && typeof s.t === 'object') {
            const entries = Object.entries(s.t).filter(([, v]) => typeof v === 'number' && v > 0);
            const cpu = entries.find(([k]) => k.toLowerCase().includes('cpu'));
            const vals = cpu ? [cpu[1]] : entries.map(([, v]) => v);
            if (vals.length) temp = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
          }
          return {
            name: sys.name,
            status: sys.status || 'unknown',
            cpu: s.cpu != null ? Math.round(s.cpu * 10) / 10 : null,
            memPct: s.mp != null ? Math.round(s.mp) : null,
            diskPct: s.dp != null ? Math.round(s.dp) : null,
            temp,
          };
        } catch {
          return { name: sys.name, status: 'unknown' };
        }
      }));
      return servers;
    }).then(d => { if (d?.length) result.beszel = d; }));

  const plexUrl = gs('plex_url');
  const plexToken = gs('plex_token');
  const _plexThumb = p => p ? `/api/plex/thumb?path=${encodeURIComponent(p)}&mt=${MEDIA_TOKEN}` : null;
  if (plexUrl && plexToken)
    p.push(_wFetch('plex', 30000, async () => {
      const base = plexUrl.replace(/\/$/, '');
      const headers = { 'X-Plex-Token': plexToken, Accept: 'application/json' };
      const sessR = await fetch(`${base}/status/sessions`, { headers, signal: AbortSignal.timeout(8000) });
      if (!sessR.ok) return null;
      const sessData = await sessR.json();
      const sessions = sessData.MediaContainer?.Metadata || [];
      if (sessions.length) {
        return {
          type: 'playing',
          items: sessions.map(s => ({
            title: s.grandparentTitle ? `${s.grandparentTitle} — ${s.title}` : s.title,
            user: s.User?.title || '',
            thumb: _plexThumb(s.grandparentThumb || s.parentThumb || s.thumb),
            pct: s.viewOffset && s.duration ? Math.round((s.viewOffset / s.duration) * 100) : null,
            state: s.Player?.state || 'playing',
          })),
        };
      }
      // Nothing playing — show recently added
      const recentR = await fetch(`${base}/library/recentlyAdded?X-Plex-Token=${plexToken}&X-Plex-Container-Start=0&X-Plex-Container-Size=6`, { headers, signal: AbortSignal.timeout(8000) });
      if (!recentR.ok) return null;
      const recentData = await recentR.json();
      const recent = recentData.MediaContainer?.Metadata || [];
      if (!recent.length) return null;
      return {
        type: 'recent',
        items: recent.map(r => ({
          title: r.grandparentTitle ? `${r.grandparentTitle} — ${r.title}` : r.title,
          year: r.year || '',
          thumb: _plexThumb(r.grandparentThumb || r.parentThumb || r.thumb),
        })),
      };
    }).then(d => { if (d) result.plex = d; }));

  // ── Moen Flo ───────────────────────────────────────────────────────────────
  // Shared HA fetch helper (reused for UniFi too)
  const haBaseUrl = (gs('ha_url') || '').replace(/\/$/, '');
  const haAuthToken = gs('ha_token');
  const haGet = async (entityId) => {
    if (!entityId || !haBaseUrl || !haAuthToken) return null;
    const r = await fetch(`${haBaseUrl}/api/states/${entityId}`, {
      headers: { 'Authorization': `Bearer ${haAuthToken}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`HA ${r.status} for ${entityId}`);
    const d = await r.json();
    return d;
  };
  const haNum = (s) => { const n = parseFloat(s?.state); return isNaN(n) ? 0 : n; };
  // Gallons per day for the last 7 full days: the daily counter resets at midnight, so
  // each day's total is the highest reading seen that day.
  const moenWeek = async (entityId) => {
    if (!entityId || !haBaseUrl || !haAuthToken) return [];
    const start = new Date(Date.now() - 8 * 86400000).toISOString();
    const r = await fetch(`${haBaseUrl}/api/history/period/${start}?filter_entity_id=${encodeURIComponent(entityId)}&end_time=${encodeURIComponent(new Date().toISOString())}&minimal_response&no_attributes`, {
      headers: { 'Authorization': `Bearer ${haAuthToken}` }, signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return [];
    const rows = (await r.json())[0] || [];
    const byDay = {};
    for (const s of rows) {
      const v = parseFloat(s.state); if (isNaN(v)) continue;
      const day = localDate(new Date(s.last_changed));
      byDay[day] = Math.max(byDay[day] || 0, v);
    }
    const out = [];
    for (let i = 7; i >= 1; i--) { const d = localDate(new Date(Date.now() - i * 86400000)); out.push({ date: d, gal: Math.round(byDay[d] || 0) }); }
    return out;
  };

  // Electricity page: today's kWh and the last 7 days from an HA daily-energy sensor
  // (same shape as the water page). Merged into result.powerwall after all fetches finish.
  let powerDaily = null;
  const powerDailyEntity = gs('ha_power_daily');
  if (powerDailyEntity && haBaseUrl && haAuthToken)
    p.push(_wFetch(`power_daily:${powerDailyEntity}`, 300000, async () => {
      const [today, week] = await Promise.all([haGet(powerDailyEntity), moenWeek(powerDailyEntity).catch(() => [])]);
      return { daily_kwh: today && today.state !== 'unavailable' ? +haNum(today).toFixed(1) : null, week: week.map(d => ({ date: d.date, kwh: d.gal })) };
    }).then(d => { if (d) powerDaily = d; }));

  // Live Powerwall from HA's Teslemetry integration (the same sensors the Foyer kiosk reads).
  const pwSite = gs('ha_powerwall_site') || 'my_home';
  if (haBaseUrl && haAuthToken)
    p.push(_wFetch(`powerwall:${pwSite}`, 60000, async () => {
      const [pct, solar, grid, load, batt, gridOn] = await Promise.all(
        ['sensor.%s_percentage_charged', 'sensor.%s_solar_power', 'sensor.%s_grid_power', 'sensor.%s_load_power', 'sensor.%s_battery_power', 'binary_sensor.%s_grid_status']
          .map(e => haGet(e.replace('%s', pwSite)).catch(() => null)));
      if (!load || load.state === 'unavailable') return null;
      const kw = (s) => Math.round(haNum(s) * 10) / 10;
      return {
        battery_pct: Math.round(haNum(pct)), solar_kw: kw(solar), grid_kw: kw(grid), load_kw: kw(load), battery_kw: kw(batt),
        grid_status: gridOn && gridOn.state === 'off' ? 'Islanded' : 'Active',
      };
    }).then(d => { if (d) result.powerwall = d; }));

  // ── Homey fetch helper ──────────────────────────────────────────────────────
  const homeyBaseUrl = (gs('homey_url') || '').replace(/\/$/, '');
  const homeyAuthToken = gs('homey_token');
  // ADV-001/005 fix: use 'result' in check so {result:null} correctly returns null
  const homeyUnwrap = (body) => (body && typeof body === 'object' && 'result' in body) ? body.result : body;

  const homeyGetDevice = async (deviceId) => {
    if (!deviceId || !homeyBaseUrl || !homeyAuthToken) return null;
    const r = await fetch(`${homeyBaseUrl}/api/manager/devices/device/${deviceId}/`, {
      headers: { 'Authorization': `Bearer ${homeyAuthToken}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error(`Homey ${r.status} for device ${deviceId}`);
    return homeyUnwrap(await r.json());
  };

  const homeyGetUser = async (userId) => {
    if (!userId || !homeyBaseUrl || !homeyAuthToken) return null;
    const r = await fetch(`${homeyBaseUrl}/api/manager/users/user/${userId}/`, {
      headers: { 'Authorization': `Bearer ${homeyAuthToken}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) throw new Error(`Homey ${r.status} for user ${userId}`);
    return homeyUnwrap(await r.json());
  };

  const haFlowEntity = gs('ha_moen_flow');
  const moenUser = gs('moen_user');
  const moenPass = gs('moen_pass');
  const useMoenHa = !!(haBaseUrl && haAuthToken && haFlowEntity);
  if (useMoenHa || (moenUser && moenPass))
    p.push(_wFetch(useMoenHa ? 'moen:ha' : 'moen:direct', 300000, async () => {
      if (useMoenHa) {
        const [flow, psi, daily, mode, alert] = await Promise.all([
          haGet(haFlowEntity),
          haGet(gs('ha_moen_pressure')),
          haGet(gs('ha_moen_daily')),
          haGet(gs('ha_moen_mode')),
          haGet(gs('ha_moen_alert')),
        ]);
        if (!flow) throw new Error('HA Moen: flow entity returned null — check entity ID and HA connection');
        if (flow.state === 'unavailable') throw new Error(`HA Moen: entity ${haFlowEntity} is unavailable — is the Flo device online?`);
        return {
          flow_gpm:    +haNum(flow).toFixed(2),
          psi:         Math.round(haNum(psi)),
          daily_gal:   Math.round(haNum(daily)),
          system_mode: mode?.state || 'home',
          has_alert:   alert?.state === 'on',
          connected:   true,
          source:      'ha',
          week:        await moenWeek(gs('ha_moen_daily')).catch(() => []),
        };
      }
      // Direct Moen API fallback
      // Try new OAuth2 endpoint first (Moen migrated to api-gw in late 2024)
      let authHeader = null, apiBase = null, userId = null;
      const oauthR = await fetch('https://api-gw.meetflo.com/api/v1/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'password', username: moenUser, password: moenPass,
          client_id: '3baec26f-0e8b-4e1d-84b0-e178f05ea0a5',
          client_secret: '3baec26f-0e8b-4e1d-84b0-e178f05ea0a5',
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (oauthR.ok) {
        const d = await oauthR.json();
        if (!d.access_token) throw new Error(`Moen OAuth2 ok but no access_token in response`);
        authHeader = `Bearer ${d.access_token}`;
        userId = d.user_id;
        apiBase = 'https://api-gw.meetflo.com';
      } else {
        const oauthBody = await oauthR.text().catch(() => '');
        // Legacy endpoint — bare token, no Bearer prefix
        const legR = await fetch('https://api.meetflo.com/api/v1/users/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: moenUser, password: moenPass }),
          signal: AbortSignal.timeout(8000),
        });
        if (!legR.ok) {
          const legBody = await legR.text().catch(() => '');
          throw new Error(`Moen auth failed — OAuth2 ${oauthR.status}: ${oauthBody.slice(0,120)} | legacy ${legR.status}: ${legBody.slice(0,120)}`);
        }
        const d = await legR.json();
        if (!d.token) throw new Error(`Moen legacy auth ok but no token field in response`);
        authHeader = d.token;
        apiBase = 'https://api.meetflo.com';
      }

      let device = null;
      if (userId) {
        // New API: user → locations → location → devices
        const userR = await fetch(`${apiBase}/api/v2/users/${userId}?expand=locations`, {
          headers: { Authorization: authHeader }, signal: AbortSignal.timeout(8000),
        });
        if (!userR.ok) throw new Error(`Moen users endpoint ${userR.status}`);
        const userData = await userR.json();
        const loc = userData.locations?.[0];
        if (!loc) throw new Error(`Moen: no locations on user ${userId}`);
        const locR = await fetch(`${apiBase}/api/v2/locations/${loc.id}?expand=devices`, {
          headers: { Authorization: authHeader }, signal: AbortSignal.timeout(8000),
        });
        if (!locR.ok) throw new Error(`Moen location endpoint ${locR.status}`);
        device = (await locR.json()).devices?.[0];
      } else {
        // Legacy API: locations returns a direct array
        const locR = await fetch(`${apiBase}/api/v2/locations?expand=devices`, {
          headers: { Authorization: authHeader }, signal: AbortSignal.timeout(8000),
        });
        if (!locR.ok) throw new Error(`Moen legacy locations ${locR.status}`);
        const locs = await locR.json();
        const arr = Array.isArray(locs) ? locs : (locs?.items || []);
        device = arr[0]?.devices?.[0];
        if (!device) throw new Error(`Moen legacy: no device found. Response keys: ${Object.keys(locs||{}).join(',')}`);
      }
      if (!device) throw new Error('Moen: device is null after location fetch');
      return {
        system_mode: device.systemMode?.target || device.systemMode?.lastKnown || 'home',
        has_alert:   (device.notifications?.criticalCount || 0) > 0,
        flow_gpm:    +(device.telemetry?.current?.gpm ?? 0).toFixed(2),
        daily_gal:   Math.round(device.todayGallonsUsed ?? 0),
        psi:         Math.round(device.telemetry?.current?.psi ?? 0),
        connected:   !!device.isConnected,
        source:      'direct',
      };
    }).then(d => { if (d) result.moen = d; }));

  // ── UniFi Network ──────────────────────────────────────────────────────────
  const haClientsEntity = gs('ha_unifi_clients');
  const haRxEntity = gs('ha_unifi_rx');
  const haTxEntity = gs('ha_unifi_tx');
  const haApCountEntity = gs('ha_unifi_ap_count');
  const unifiUrl = gs('unifi_url');
  const unifiUser = gs('unifi_user');
  const unifiPass = gs('unifi_pass');
  const unifiSite = gs('unifi_site') || 'default';
  const unifiIntervalMs = Math.max(30, parseInt(gs('unifi_pull_interval') || '60')) * 1000;
  const useUnifiHa = !!(haBaseUrl && haAuthToken && (haClientsEntity || haRxEntity || haTxEntity));
  if (useUnifiHa || (unifiUrl && unifiUser && unifiPass))
    p.push(_wFetch(`unifi:${useUnifiHa ? 'ha' : unifiUrl}`, unifiIntervalMs, async () => {
      if (useUnifiHa) {
        const [clients, rx, tx, apCount] = await Promise.all([
          haGet(haClientsEntity),
          haGet(haRxEntity),
          haGet(haTxEntity),
          haApCountEntity ? haGet(haApCountEntity) : Promise.resolve(null),
        ]);
        const anchor = clients || rx || tx;
        if (!anchor) throw new Error('HA UniFi: no entities returned — check entity IDs and HA connection');
        if (anchor.state === 'unavailable') throw new Error('HA UniFi: entity is unavailable — is the UniFi controller reachable from HA?');
        return {
          clients:  clients ? Math.round(haNum(clients)) : 0,
          rx_mbps:  +haNum(rx).toFixed(1),
          tx_mbps:  +haNum(tx).toFixed(1),
          ap_count: apCount ? Math.round(haNum(apCount)) : 0,
          status:   anchor.state !== 'unavailable' ? 'up' : 'unknown',
          source:   'ha',
        };
      }
      // Direct UniFi API fallback
      // Use https.request so we can skip self-signed cert validation (common for local controllers)
      const https = require('https');
      const http  = require('http');
      function uReq(url, opts = {}) {
        return new Promise((resolve, reject) => {
          const u = new URL(url);
          const mod = u.protocol === 'https:' ? https : http;
          const body = opts.body || null;
          const req = mod.request({
            hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search, method: opts.method || 'GET',
            headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
            rejectUnauthorized: false,
          }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => resolve({ ok: res.statusCode < 400, status: res.statusCode, headers: res.headers, json: () => JSON.parse(d) }));
          });
          req.on('error', reject);
          if (body) req.write(body);
          req.end();
        });
      }
      // Normalize URL — add https:// if no protocol given
      let rawUrl = unifiUrl.replace(/\/$/, '');
      if (!/^https?:\/\//i.test(rawUrl)) rawUrl = `https://${rawUrl}`;
      const base = rawUrl;
      const loginBody = JSON.stringify({ username: unifiUser, password: unifiPass, remember: false });

      // Helper: extract CSRF token from response headers (3.2+ uses x-updated-csrf-token)
      const pickCsrf = h => h['x-updated-csrf-token'] || h['x-csrf-token'] || null;
      // Helper: parse stats from /stat/health data array
      const parseHealth = (d) => {
        const wan  = (d?.data || []).find(s => s.subsystem === 'wan')  || {};
        const wlan = (d?.data || []).find(s => s.subsystem === 'wlan') || {};
        return {
          clients:  wlan.num_user || 0,
          // API field names use hyphens: rx_bytes-r, tx_bytes-r
          rx_mbps:  +(Math.round((wan['rx_bytes-r'] || 0) / 125000 * 10) / 10).toFixed(1),
          tx_mbps:  +(Math.round((wan['tx_bytes-r'] || 0) / 125000 * 10) / 10).toFixed(1),
          ap_count: wlan.num_ap || 0,
          status:   (wan.status === 'ok' || wan.status === 'connected') ? 'up' : (wan.status || 'unknown'),
          source:   'direct',
        };
      };

      // Try UniFi OS path first (UDM/UDM-Pro/Cloud Key Gen2+)
      // Bootstrap CSRF via GET before login — required on firmware 3.2+ (HA aiounifi pattern)
      let csrfToken = null; let cookieStr = '';
      const bootstrap = await uReq(`${base}/`, { method: 'GET' }).catch(() => null);
      if (bootstrap) csrfToken = pickCsrf(bootstrap.headers);

      const loginHeaders = { 'Content-Type': 'application/json', ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) };
      const osAuth = await uReq(`${base}/api/auth/login`, { method: 'POST', body: loginBody, headers: loginHeaders }).catch(() => null);
      if (osAuth?.ok) {
        const setCookies = Array.isArray(osAuth.headers['set-cookie']) ? osAuth.headers['set-cookie'] : (osAuth.headers['set-cookie'] ? [osAuth.headers['set-cookie']] : []);
        cookieStr = setCookies.map(c => c.split(';')[0]).join('; ');
        csrfToken = pickCsrf(osAuth.headers) || csrfToken;
        const healthR = await uReq(`${base}/proxy/network/api/s/${unifiSite}/stat/health`, {
          headers: { Cookie: cookieStr, ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) },
        }).catch(e => { throw new Error(`UniFi OS health check network error: ${e.message}`); });
        if (healthR?.ok) return parseHealth(healthR.json());
        throw new Error(`UniFi OS login ok but health check failed ${healthR?.status} — site "${unifiSite}"`);
      }
      // Classic controller fallback (port 8443 by default)
      const authR = await uReq(`${base}/api/login`, { method: 'POST', body: loginBody }).catch(e => { throw new Error(`UniFi classic login network error: ${e.message}`); });
      if (!authR?.ok) throw new Error(`UniFi login failed — OS path: ${osAuth?.status ?? 'network err'}, classic: ${authR?.status ?? 'network err'}`);
      const rawCookies = Array.isArray(authR.headers['set-cookie']) ? authR.headers['set-cookie'] : [authR.headers['set-cookie'] || ''];
      cookieStr = rawCookies.map(c => c.split(';')[0]).join('; ');
      const healthR = await uReq(`${base}/api/s/${unifiSite}/stat/health`, { headers: { Cookie: cookieStr } }).catch(e => { throw new Error(`UniFi health check network error: ${e.message}`); });
      if (!healthR?.ok) throw new Error(`UniFi health endpoint ${healthR?.status} for site "${unifiSite}"`);
      return parseHealth(healthR.json());
    }).then(d => { if (d) result.unifi = d; }));

  // ── Who's Home ────────────────────────────────────────────────────────────
  const personEntitiesStr    = gs('ha_person_entities');
  const homeyPersonDevicesStr = gs('homey_person_devices');
  const presenceSource       = gs('presence_source') || 'both'; // 'ha' | 'homey' | 'both'
  const useHaPersons    = presenceSource !== 'homey' && !!(haBaseUrl && haAuthToken && personEntitiesStr);
  const useHomeyPersons = presenceSource !== 'ha'    && !!(homeyBaseUrl && homeyAuthToken && homeyPersonDevicesStr);
  if (useHaPersons || useHomeyPersons)
    p.push(_wFetch('who_home', 60000, async () => {
      const persons = [];
      if (useHaPersons) {
        const ids = personEntitiesStr.split(',').map(s => s.trim()).filter(Boolean);
        const results = await Promise.all(ids.map(id => haGet(id).catch(() => null)));
        results.forEach((s, i) => {
          if (!s) return;
          persons.push({
            entity_id: ids[i],
            name:  s.attributes?.friendly_name || ids[i].replace('person.', '').replace(/_/g, ' '),
            state: s.state || 'unknown',
            source: 'ha',
          });
        });
      }
      if (useHomeyPersons) {
        const ids = homeyPersonDevicesStr.split(',').map(s => s.trim()).filter(Boolean);
        const users = await Promise.all(ids.map(id => homeyGetUser(id).catch(() => null)));
        users.forEach((u, i) => {
          if (!u) return;
          persons.push({
            entity_id: ids[i],
            name:  u.name || ids[i],
            state: u.present === true ? 'home' : u.present === false ? 'not_home' : 'unknown',
            source: 'homey',
          });
        });
      }
      // Deduplicate: entity_id first, then first+last name (ignores middle name/initial differences)
      const seenId = new Set();
      const seenName = new Set();
      const unique = [];
      for (const p of persons) {
        if (seenId.has(p.entity_id)) continue;
        const parts = (p.name || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
        const nameKey = parts.length >= 2 ? `${parts[0]} ${parts[parts.length - 1]}` : parts[0] || '';
        if (nameKey && seenName.has(nameKey)) continue;
        seenId.add(p.entity_id);
        if (nameKey) seenName.add(nameKey);
        unique.push(p);
      }
      if (!unique.length) return null;
      return { persons: unique };
    }).then(d => { if (d) result.who_home = d; }));

  // ── Thermostat (HA climate or Homey thermostat) ────────────────────────────
  const climateEntity = gs('ha_climate_entity');
  const homeyClimateDevice = gs('homey_climate_device');
  const useHaClimate    = !!(haBaseUrl && haAuthToken && climateEntity);
  const useHomeyClimate = !!(homeyBaseUrl && homeyAuthToken && homeyClimateDevice);
  if (useHaClimate || useHomeyClimate)
    p.push(_wFetch('thermostat', 60000, async () => {
      if (useHaClimate) {
        // F1 fix: catch HA failure and fall through to Homey if available
        try {
          const s = await haGet(climateEntity);
          if (!s) throw new Error(`HA thermostat: entity ${climateEntity} returned null — check entity ID`);
          return {
            name:         s.attributes?.friendly_name || climateEntity.replace('climate.', ''),
            current_temp: s.attributes?.current_temperature ?? null,
            target_temp:  s.attributes?.temperature ?? null,
            mode:         s.state || 'off',
            action:       s.attributes?.hvac_action || '',
            humidity:     s.attributes?.current_humidity ?? s.attributes?.humidity ?? null,
            unit:         gs('temperature_unit') || 'F',
            unavailable:  s.state === 'unavailable',
            source:       'ha',
          };
        } catch(e) {
          if (!useHomeyClimate) throw e; // no fallback — propagate so _wFetch logs the error
          console.warn(`[thermostat] HA failed, trying Homey: ${e.message}`);
          // fall through to Homey below
        }
      }
      // Homey path — reached when HA not configured or HA failed with Homey as backup
      const d = await homeyGetDevice(homeyClimateDevice);
      if (!d) throw new Error(`Homey thermostat: device ${homeyClimateDevice} returned null — check device ID`);
      return {
        name:         d.name || homeyClimateDevice,
        current_temp: d.capabilitiesObj?.measure_temperature?.value ?? null,
        target_temp:  d.capabilitiesObj?.target_temperature?.value ?? null,
        mode:         d.capabilitiesObj?.thermostat_mode?.value || 'auto',
        action:       '',
        humidity:     d.capabilitiesObj?.measure_humidity?.value ?? null,
        unit:         gs('temperature_unit') || 'F',
        unavailable:  false,
        source:       'homey',
      };
    }).then(d => { if (d) result.thermostat = d; }));

  // ── Sensor tiles — HA entities + Homey devices merged ────────────────────
  const sensorEntitiesStr  = gs('ha_sensor_entities');
  const homeyDevicesStr    = gs('homey_sensor_devices');
  const useHaSensors    = !!(haBaseUrl && haAuthToken && sensorEntitiesStr);
  const useHomeySensors = !!(homeyBaseUrl && homeyAuthToken && homeyDevicesStr);
  // Priority order for picking which Homey capability to surface
  const HOMEY_CAP_PRIORITY = ['alarm_motion','alarm_contact','alarm_smoke','alarm_co','alarm_water','locked','onoff','measure_temperature','measure_humidity','measure_power','measure_battery'];
  if (useHaSensors || useHomeySensors) {
    p.push(_wFetch('ha_sensors', 30000, async () => {
      const sensors = [];
      if (useHaSensors) {
        const ids = sensorEntitiesStr.split(',').map(s => s.trim()).filter(Boolean);
        const results = await Promise.all(ids.map(id => haGet(id).catch(() => null)));
        results.forEach((s, i) => {
          if (!s) return;
          sensors.push({
            entity_id: ids[i],
            domain: ids[i].split('.')[0],
            name: s.attributes?.friendly_name || ids[i].replace(/^[^.]+\./, '').replace(/_/g, ' '),
            state: s.state,
            unit: s.attributes?.unit_of_measurement || '',
            device_class: s.attributes?.device_class || '',
            source: 'ha',
          });
        });
      }
      if (useHomeySensors) {
        const ids = homeyDevicesStr.split(',').map(s => s.trim()).filter(Boolean);
        const devices = await Promise.all(ids.map(id => homeyGetDevice(id).catch(() => null)));
        devices.forEach((d, i) => {
          if (!d) return;
          const capObj = d.capabilitiesObj || {};
          // Pick most relevant capability
          let capKey = HOMEY_CAP_PRIORITY.find(k => capObj[k]?.value != null);
          if (!capKey) capKey = Object.keys(capObj).find(k => capObj[k]?.value != null);
          const capData = capKey ? capObj[capKey] : null;
          const rawVal  = capData?.value;
          // locked capability: true=locked (safe), false=unlocked (alert) — preserve as strings so stateColor works correctly
          const state   = capKey === 'locked'
            ? (rawVal === true ? 'locked' : rawVal === false ? 'unlocked' : 'unknown')
            : (rawVal === true ? 'on' : rawVal === false ? 'off' : rawVal != null ? String(rawVal) : 'unknown');
          const unit    = capData?.units || '';
          sensors.push({
            entity_id: ids[i],
            domain: 'homey',
            device_type: d.class || '',
            name: d.name || ids[i],
            state,
            unit,
            device_class: capKey || '',
            source: 'homey',
          });
        });
      }
      if (!sensors.length) return null;
      return { sensors };
    }).then(d => { if (d) result.ha_sensors = d; }));
  }

  // Evict stale dated cache keys (wotd: daily, compliment: hourly) to prevent unbounded memory growth
  const _today = localDate(); // local date — avoids word changing at UTC midnight (8 PM Eastern etc.)
  const _hour  = new Date().toISOString().slice(0, 13);
  const _uptimeKey = `uptime:${gs('uptime_urls')}`;
  for (const k of Object.keys(_wCache)) {
    if ((k.startsWith('wotd:') && k !== `wotd:${_today}`) ||
        (k.startsWith('compliment:') && k !== `compliment:${_hour}`) ||
        (k.startsWith('quote:') && k !== `quote:${_today}`) ||
        (k.startsWith('uptime:') && k !== _uptimeKey)) {
      delete _wCache[k]; delete _wErrors[k];
    }
  }

  // Word of the day — word list for selection, definition from Free Dictionary API, stale cache as fallback
  p.push(_wFetch(`wotd:${_today}`, 86400000, async () => {
    const words = [
      'serendipity','ephemeral','petrichor','mellifluous','equanimity','laconic','sanguine',
      'ebullient','taciturn','perspicacious','ineffable','magnanimous','pernicious','recalcitrant',
      'propitious','truculent','sagacious','bellicose','vicarious','nonchalant','garrulous',
      'acerbic','fastidious','intrepid','languid','mercurial','nebulous','opulent','quixotic',
      'stoic','ubiquitous','wistful','altruistic','circumspect','erudite','fervent','gregarious',
      'haughty','indolent','judicious','luminous','nascent','pensive','reticent','tenuous',
      'vivacious','whimsical','alacrity','brevity','cogent','diffident','elusive','fortuitous',
      'halcyon','impetuous','jocular','laudable','meticulous','nuanced','oblivious','palpable',
      'quintessential','scrupulous','umbrage','winsome','zephyr','obfuscate','perfidious',
      'loquacious','insouciant','sycophant','verisimilitude','vociferous','tenacious','obstinate',
      'mendacious','lethargic','deferential','rapturous','serene','timorous','unequivocal',
      'exuberant','felicitous','grandiloquent','inscrutable','imperious','kinetic','ostentatious',
      'prudent','querulous','reverent','benevolent','diligent','munificent','resilient','vigilant',
      'zealous','candid','transient','heuristic','melancholy','audacious','diaphanous','cogitate',
    ];
    const dayOfYear = Math.floor((Date.now() - new Date(new Date().getFullYear(),0,0)) / 86400000);
    const word = words[dayOfYear % words.length];
    const r = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${word}`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    const d = await r.json();
    const entry = d[0];
    const meaning = entry?.meanings?.[0];
    const def = meaning?.definitions?.[0];
    if (!entry?.word || !def?.definition) return null;
    const phonetics = entry.phonetics || [];
    const phonetic = entry.phonetic || phonetics.find(p => p.text)?.text || '';
    return { word: entry.word, partOfSpeech: meaning.partOfSpeech || '', definition: def.definition, example: def.example || '', phonetic };
  }).then(d => { if (d) result.wotd = d; }));

  // Sunrise / sunset + moon phase — sunrisesunset.io (free, no key)
  {
    const lat = gs('weather_lat'); const lon = gs('weather_lon');
    if (lat && lon) {
      p.push(_wFetch(`sun:${lat}:${lon}`, 1800000, async () => {
        const r = await fetch(`https://api.sunrisesunset.io/json?lat=${lat}&lng=${lon}&date=today`, { signal: AbortSignal.timeout(6000) });
        if (!r.ok) return null;
        const d = await r.json();
        if (d.status !== 'OK') return null;
        const x = d.results;
        return { sunrise: x.sunrise, sunset: x.sunset, golden_hour: x.golden_hour, moon_phase: x.moon_phase, moon_illumination: x.moon_illumination };
      }).then(d => { if (d) result.sun = d; }));
    }
  }

  // Daily compliment — affirmations.dev (free, no key)
  p.push(_wFetch(`compliment:${_hour}`, 21600000, async () => {
    const r = await fetch('https://www.affirmations.dev/', { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    const d = await r.json();
    return d.affirmation ? { text: d.affirmation } : null;
  }).then(d => { if (d) result.compliment = d; }));

  await Promise.allSettled(p);
  if (result.powerwall && powerDaily) result.powerwall = { ...result.powerwall, ...powerDaily };
  res.json(result);
});

// Debug: which widgets are loaded and what errors occurred
app.get('/api/widgets/debug', requireAdmin, (req, res) => {
  res.json({
    cached: Object.fromEntries(Object.entries(_wCache).map(([k,v])=>[k,{age_s: Math.round((Date.now()-v.at)/1000), has_data: v.data!==null}])),
    errors: _wErrors,
    settings: {
      has_moen:         !!(gs('moen_user') && gs('moen_pass')),
      has_unifi:        !!(gs('unifi_url') && gs('unifi_user') && gs('unifi_pass')),
      unifi_url:        gs('unifi_url'),
      ha_url:           gs('ha_url'),
      ha_has_token:     !!gs('ha_token'),
      ha_moen_flow:     gs('ha_moen_flow'),
      ha_moen_pressure: gs('ha_moen_pressure'),
      ha_moen_daily:    gs('ha_moen_daily'),
      ha_moen_mode:     gs('ha_moen_mode'),
      ha_moen_alert:    gs('ha_moen_alert'),
      ha_unifi_clients:    gs('ha_unifi_clients'),
      ha_unifi_rx:         gs('ha_unifi_rx'),
      ha_unifi_tx:         gs('ha_unifi_tx'),
      ha_person_entities:   gs('ha_person_entities'),
      ha_climate_entity:    gs('ha_climate_entity'),
      homey_person_devices: gs('homey_person_devices'),
      homey_climate_device: gs('homey_climate_device'),
      moen_source:         !!(gs('ha_url') && gs('ha_token') && gs('ha_moen_flow')) ? 'ha' : 'direct',
      unifi_source:        !!(gs('ha_url') && gs('ha_token') && (gs('ha_unifi_clients')||gs('ha_unifi_rx')||gs('ha_unifi_tx'))) ? 'ha' : 'direct',
    },
  });
});

// ── Routes: Music (Last.fm now-playing) ──────────────────────────────────────
let _lastfmCache = null; let _lastfmCacheAt = 0;

app.get('/api/plex/thumb', async (req, res) => {
  if (!safeCompare(req.query.mt || '', MEDIA_TOKEN)) return res.status(401).end();
  const plexUrl = gs('plex_url');
  const plexToken = gs('plex_token');
  if (!plexUrl || !plexToken) return res.status(404).end();
  const thumbPath = req.query.path;
  if (!thumbPath || !thumbPath.startsWith('/')) return res.status(400).end();
  // Block absolute/external URLs, path traversal, and query string injection
  if (/^\/\/|https?:\/\//.test(thumbPath)) return res.status(400).end();
  if (thumbPath.includes('..') || thumbPath.includes('?') || thumbPath.includes('#')) return res.status(400).end();
  try {
    const base = plexUrl.replace(/\/$/, '');
    // Ask Plex for a 320x480 copy: originals are up to 1920x2880 (~22 MB decoded each),
    // which exhausts the kitchen TV's WebView tile memory. Cards draw them at 72-160 px.
    const r = await fetch(`${base}/photo/:/transcode?width=320&height=480&minSize=1&upscale=0&url=${encodeURIComponent(thumbPath)}&X-Plex-Token=${plexToken}`, {
      headers: { 'X-Plex-Token': plexToken, Accept: 'image/*' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      console.error(`[plex/thumb] ${r.status} for path: ${thumbPath}`);
      return res.status(r.status).end();
    }
    const buf = await r.arrayBuffer();
    res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.from(buf));
  } catch { res.status(502).end(); }
});

app.get('/api/music/now-playing', requireAuth, async (req, res) => {
  try {
    if (_lastfmCache && Date.now() - _lastfmCacheAt < 8000) return res.json(_lastfmCache);
    // HA media players take priority over Last.fm — scan all speakers (not
    // TVs) rather than one pinned entity, so it doesn't matter which Sonos
    // zone is actually playing.
    const haUrl = (gs('ha_url') || '').replace(/\/$/, '');
    const haToken = gs('ha_token') || '';
    if (haUrl && haToken) {
      const r = await fetch(`${haUrl}/api/states`, {
        headers: { Authorization: `Bearer ${haToken}` },
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) {
        const states = await r.json();
        const playing = Array.isArray(states)
          ? states.find(s => s.entity_id?.startsWith('media_player.') && s.state === 'playing' && s.attributes?.media_content_type === 'music')
          : null;
        if (playing) {
          const attrs = playing.attributes || {};
          const ep = attrs.entity_picture || '';
          _lastfmCache = { playing: true, title: attrs.media_title || '', artist: attrs.media_artist || '', thumb: ep.startsWith('http') ? ep : '' };
        } else {
          _lastfmCache = { playing: false };
        }
        _lastfmCacheAt = Date.now();
        return res.json(_lastfmCache);
      }
      // HA unreachable — fall through to Last.fm
    }
    // Last.fm fallback
    const key  = gs('lastfm_api_key');
    const user = gs('lastfm_user');
    if (!key || !user) return res.json({ playing: false });
    const url = `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(user)}&api_key=${encodeURIComponent(key)}&format=json&limit=1`;
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return res.json({ playing: false });
    const d = await r.json();
    const track = d?.recenttracks?.track?.[0];
    if (!track || track['@attr']?.nowplaying !== 'true') {
      _lastfmCache = { playing: false };
      _lastfmCacheAt = Date.now();
      return res.json(_lastfmCache);
    }
    const thumb = track.image?.find(i => i.size === 'medium')?.['#text'] || '';
    _lastfmCache = {
      playing: true,
      title:   track.name || '',
      artist:  track.artist?.['#text'] || '',
      thumb:   thumb && !thumb.includes('2a96cbd8b46e442fc41c2b86b821562f') ? thumb : '',
    };
    _lastfmCacheAt = Date.now();
    return res.json(_lastfmCache);
  } catch { res.json({ playing: false }); }
});

// ── Routes: Photos (screensaver) ──────────────────────────────────────────────
app.get('/api/photos', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM photos ORDER BY created_at DESC').all());
});

app.get('/api/photos/token', requireAuth, (req, res) => {
  res.json({ token: jwt.sign({ typ: 'photo' }, getJwtSecret(), { expiresIn: '1h' }), expires_in: 3600 });
});

app.post('/api/photos', requireAuth, async (req, res) => {
  const { filename, data } = req.body;
  const photo = parsePhotoDataUrl(data);
  if (!filename || !photo) return res.status(400).json({ error: 'filename and JPEG, PNG, WebP, GIF or HEIC image data required' });
  const safe = `${require('crypto').randomUUID()}.${photo.ext}`;
  try {
    await fs.promises.writeFile(path.join(PHOTOS_DIR, safe), photo.buf);
    const r = db.prepare('INSERT INTO photos (filename) VALUES (?)').run(safe);
    res.json({ id: r.lastInsertRowid, filename: safe });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/photos/:id', requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM photos WHERE id=?').get(Number(req.params.id));
  if (p) {
    try { fs.unlinkSync(path.join(PHOTOS_DIR, p.filename)); } catch {}
    db.prepare('DELETE FROM photos WHERE id=?').run(Number(req.params.id));
  }
  res.json({ ok: true });
});

// ── Routes: Documents ─────────────────────────────────────────────────────────
app.get('/api/documents', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM documents ORDER BY created_at DESC').all());
});

app.post('/api/documents', requireAdmin, async (req, res) => {
  const { title, category = 'Other', member_id = null, filename, data } = req.body;
  if (!title?.trim() || !filename || !data?.startsWith('data:')) return res.status(400).json({ error: 'title, filename, and file data required' });
  const mime_type = data.slice(5, data.indexOf(';')) || 'application/octet-stream';
  const ext = (filename.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const safe = `${require('crypto').randomUUID()}.${ext}`; // two uploads in the same ms used to collide
  try {
    await fs.promises.writeFile(path.join(DOCS_DIR, safe), Buffer.from(data.split(',')[1], 'base64'));
    const r = db.prepare('INSERT INTO documents (title, category, member_id, filename, mime_type) VALUES (?,?,?,?,?)')
      .run(title.trim(), category.trim() || 'Other', member_id, safe, mime_type);
    res.json({ id: r.lastInsertRowid, title: title.trim(), category, member_id, filename: safe, mime_type });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/documents/:id/file', requireAuth, (req, res) => {
  const doc = db.prepare('SELECT * FROM documents WHERE id=?').get(Number(req.params.id));
  if (!doc) return res.status(404).json({ error: 'not found' });
  const filePath = path.join(DOCS_DIR, doc.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'file missing' });
  // The type was whatever the uploader claimed, so only known-safe types open
  // in the browser; anything else (HTML, SVG, scripts) downloads instead of
  // running on the Kith site.
  const inlineOk = /^(application\/pdf|image\/(png|jpeg|gif|webp|heic)|text\/plain)$/.test(doc.mime_type || '');
  res.setHeader('Content-Type', inlineOk ? doc.mime_type : 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${inlineOk ? 'inline' : 'attachment'}; filename="${encodeURIComponent(doc.title)}"`);
  res.sendFile(filePath);
});

app.delete('/api/documents/:id', requireAdmin, (req, res) => {
  const doc = db.prepare('SELECT * FROM documents WHERE id=?').get(Number(req.params.id));
  if (doc) {
    try { fs.unlinkSync(path.join(DOCS_DIR, doc.filename)); } catch {}
    db.prepare('DELETE FROM documents WHERE id=?').run(Number(req.params.id));
  }
  res.json({ ok: true });
});

// ── Routes: Bookmarks ─────────────────────────────────────────────────────────
app.get('/api/bookmarks', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM bookmarks ORDER BY category, id').all());
});

app.post('/api/bookmarks', requireAuth, (req, res) => {
  const { title, url, category = '', emoji = '🔗' } = req.body;
  if (!title?.trim() || !url?.trim()) return res.status(400).json({ error: 'title and url required' });
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'url must start with http:// or https://' });
  const r = db.prepare('INSERT INTO bookmarks (title, url, category, emoji) VALUES (?,?,?,?)').run(title.trim(), url.trim(), category.trim(), emoji);
  res.status(201).json({ id: r.lastInsertRowid, title: title.trim(), url: url.trim(), category: category.trim(), emoji });
});

app.delete('/api/bookmarks/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM bookmarks WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/beszel/test', requireAdmin, async (req, res) => {
  const url = gs('beszel_url'); const user = gs('beszel_user'); const pass = gs('beszel_pass');
  if (!url) return res.json({ error: 'beszel_url not configured' });
  if (!user || !pass) return res.json({ error: 'beszel credentials not configured' });
  try {
    const base = url.replace(/\/$/, '');
    const authR = await fetch(`${base}/api/collections/users/auth-with-password`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identity: user, password: pass }), signal: AbortSignal.timeout(8000),
    });
    const authBody = await authR.json();
    if (!authR.ok) return res.json({ error: 'auth failed', detail: authBody });
    const { token } = authBody;
    const sysR = await fetch(`${base}/api/collections/systems/records?perPage=10`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000),
    });
    const sysBody = await sysR.json();
    if (!sysR.ok) return res.json({ error: 'systems fetch failed', detail: sysBody });
    const firstSys = sysBody.items?.[0];
    let statsBody = null;
    if (firstSys) {
      const statsR = await fetch(
        `${base}/api/collections/system_stats/records?filter=${encodeURIComponent(`system='${firstSys.id}'`)}&sort=-created&perPage=1`,
        { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) }
      );
      statsBody = await statsR.json();
    }
    res.json({ systems: sysBody, firstStats: statsBody });
  } catch (e) { res.json({ error: e.message }); }
});

app.get('/api/nextdns/test', requireAdmin, async (req, res) => {
  const key = gs('nextdns_api_key'); const profile = gs('nextdns_profile_id');
  if (!key) return res.json({ error: 'nextdns_api_key not configured' });
  if (!profile) return res.json({ error: 'nextdns_profile_id not configured' });
  try {
    const r = await fetch(`https://api.nextdns.io/profiles/${profile}/analytics/status?from=-24h`, {
      headers: { 'X-Api-Key': key }, signal: AbortSignal.timeout(10000),
    });
    res.json({ status: r.status, ok: r.ok, body: await r.json() });
  } catch (e) { res.json({ error: e.message }); }
});

// ── Routes: Email inbound (Cloudflare Email Worker webhook) ───────────────────

async function callAiForEvent(subject, body) {
  const sys = 'You extract calendar event details from emails. Respond with JSON only — no explanation, no markdown.\nSchema: {"event_name":"...","event_date":"YYYY-MM-DD","event_time":"H:MM AM/PM or All day","recurrence":"One-time|Weekly|Monthly|Annual","confidence":"high|medium|low"}\nIf no specific calendar event with a date is present, respond: {"event_name":"","confidence":"low"}';
  return callAi(sys, `Subject: ${subject}\nBody: ${body.slice(0, 3000)}`);
}

// The key for the chosen provider. Anthropic keys (saved or env) are never sent to another provider.
function aiKeyFor(provider, getSetting) {
  return getSetting('ai_api_key') || (provider === 'anthropic' ? getSetting('anthropic_api_key') || process.env.ANTHROPIC_API_KEY || '' : '');
}

async function callAiWithMedia(imageBase64, mimeType) {
  const getSetting = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const provider = getSetting('ai_provider') || 'anthropic';
  const apiKey = aiKeyFor(provider, getSetting);
  if (!apiKey) return [];
  const prompt = 'Extract all calendar events from this image or document. Return JSON only, no other text.\nReturn: {"events":[{"event_name":"...","event_date":"YYYY-MM-DD or natural language","event_time":"H:MM AM/PM or All day","recurrence":"One-time|Weekly|Monthly|etc","confidence":"high|medium|low"}]}\nReturn {"events":[]} if no events found.';
  try {
    let text;
    const aiTimeout = AbortSignal.timeout(15000);
    if (provider === 'gemini') {
      const data = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ inlineData: { mimeType, data: imageBase64 } }, { text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } }),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    } else if (provider === 'anthropic') {
      const data = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 800, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: mimeType, data: imageBase64 } }, { type: 'text', text: prompt }] }] }),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.content?.[0]?.text;
    } else if (provider === 'openai' || provider === 'groq') {
      // Vision-capable OpenAI-compatible providers only — DeepSeek has no vision model
      const baseUrl = provider === 'groq' ? 'https://api.groq.com/openai/v1' : 'https://api.openai.com/v1';
      const model = provider === 'groq' ? 'llama-3.2-90b-vision-preview' : 'gpt-4o-mini';
      const data = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({ model, max_tokens: 800, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } }, { type: 'text', text: prompt }] }] }),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.choices?.[0]?.message?.content;
    } else {
      return []; // provider doesn't support vision (deepseek, etc.)
    }
    if (text) text = text.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '').trim();
    const parsed = text ? JSON.parse(text) : null;
    return Array.isArray(parsed?.events) ? parsed.events : [];
  } catch { return []; }
}

async function callAiForPantryPhotos(imagesBase64, mimeType) {
  const getSetting = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const provider = getSetting('ai_provider') || 'anthropic';
  const apiKey = aiKeyFor(provider, getSetting);
  if (!apiKey) return [];
  const prompt = 'These photos show groceries or pantry items, possibly the same haul spread across multiple photos. Identify each distinct item and estimate a reasonable quantity (count identical items when visibly countable, otherwise use 1). Deduplicate items that appear in more than one photo. Return JSON only, no other text.\nReturn: {"items":[{"name":"...","quantity":1,"unit":"","category":"Produce|Dairy|Meat|Grains|Snacks|Drinks|Spices|Frozen|Other"}]}\nReturn {"items":[]} if nothing recognizable is found.';
  try {
    const aiTimeout = AbortSignal.timeout(30000);
    let text;
    if (provider === 'gemini') {
      const parts = imagesBase64.map(data => ({ inlineData: { mimeType, data } }));
      parts.push({ text: prompt });
      const data = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: 'application/json' } }),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    } else if (provider === 'anthropic') {
      const content = imagesBase64.map(data => ({ type: 'image', source: { type: 'base64', media_type: mimeType, data } }));
      content.push({ type: 'text', text: prompt });
      const data = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 1500, messages: [{ role: 'user', content }] }),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.content?.[0]?.text;
    } else if (provider === 'openai' || provider === 'groq') {
      const baseUrl = provider === 'groq' ? 'https://api.groq.com/openai/v1' : 'https://api.openai.com/v1';
      const model = provider === 'groq' ? 'llama-3.2-90b-vision-preview' : 'gpt-4o-mini';
      const content = imagesBase64.map(data => ({ type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}` } }));
      content.push({ type: 'text', text: prompt });
      const data = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({ model, max_tokens: 1500, messages: [{ role: 'user', content }] }),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.choices?.[0]?.message?.content;
    } else {
      return []; // provider doesn't support vision
    }
    if (text) text = text.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '').trim();
    const parsed = text ? JSON.parse(text) : null;
    return Array.isArray(parsed?.items) ? parsed.items : [];
  } catch (e) { console.warn('[ai] pantry photo parse failed:', e.message); return []; }
}

// Fetch a URL a member typed in, refusing anything that resolves to the home
// network or the host itself (Home Assistant, the router, Docker). Redirects
// are followed by hand so each hop is checked too (2026-11-23 review).
const _blocked = new (require('net').BlockList)();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) _blocked.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]]) _blocked.addSubnet(a, n, 'ipv6');
function _isBlockedIp(ip) {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (m) ip = m[1];
  return _blocked.check(ip, require('net').isIPv6(ip) ? 'ipv6' : 'ipv4');
}
async function publicFetch(url, opts = {}, hops = 3) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('only http(s) URLs');
  const addrs = await require('dns').promises.lookup(u.hostname.replace(/^\[|\]$/g, ''), { all: true });
  if (!addrs.length || addrs.some(a => _isBlockedIp(a.address))) throw new Error('URL points at a private address');
  const res = await fetch(u, { ...opts, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
    if (hops <= 0) throw new Error('too many redirects');
    return publicFetch(new URL(res.headers.get('location'), u).href, opts, hops - 1);
  }
  return res;
}

async function checkWishlistPrice(url) {
  try {
    const res = await publicFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const text = stripHtml(html).slice(0, 6000);
    const result = await callAi(
      'Extract the current price of the main product from this webpage text. Respond with JSON only, no explanation.\nSchema: {"price": 19.99, "found": true} or {"price": null, "found": false} if no clear price is present.',
      text
    );
    return (result && result.found && typeof result.price === 'number') ? result.price : null;
  } catch { return null; }
}

// Record a price-check attempt. A failed/null check still updates last_checked
// (so staleness is visible) but never overwrites a previously-known-good price —
// one flaky fetch shouldn't erase real data.
function recordWishlistCheck(id, price) {
  if (price != null) {
    db.prepare('UPDATE wishlist_items SET current_price=?,last_checked=? WHERE id=?').run(price, new Date().toISOString(), id);
  } else {
    db.prepare('UPDATE wishlist_items SET last_checked=? WHERE id=?').run(new Date().toISOString(), id);
  }
}

// Models occasionally add commentary after the JSON ("Unexpected non-whitespace character after
// JSON"), which used to drop that email's result. Fall back to the first balanced {...} / [...].
function parseAiJson(text) {
  try { return JSON.parse(text); } catch (e) {
    const start = text.search(/[{[]/);
    if (start < 0) throw e;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth++;
      else if ((c === '}' || c === ']') && --depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
    throw e;
  }
}

// Shared AI caller — system prompt + user content, returns parsed JSON or null
async function callAi(systemPrompt, userContent) {
  const getSetting = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const provider = getSetting('ai_provider') || 'anthropic';
  const apiKey = aiKeyFor(provider, getSetting);
  if (!apiKey) { console.warn('[ai] no API key configured'); return null; }
  try {
    let text;
    const aiTimeout = AbortSignal.timeout(15000);
    if (provider === 'gemini') {
      const data = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: systemPrompt + '\n\n' + userContent }] }], generationConfig: { responseMimeType: 'application/json' } }),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    } else if (provider === 'openai' || provider === 'groq' || provider === 'deepseek') {
      const baseUrl = provider === 'groq' ? 'https://api.groq.com/openai/v1' : provider === 'deepseek' ? 'https://api.deepseek.com/v1' : 'https://api.openai.com/v1';
      const model = provider === 'groq' ? 'llama-3.3-70b-versatile' : provider === 'deepseek' ? 'deepseek-v4-pro' : 'gpt-4o-mini';
      const supportsJsonMode = provider === 'openai' || provider === 'deepseek';
      const reqBody = { model, max_tokens: 400, messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }] };
      if (supportsJsonMode) reqBody.response_format = { type: 'json_object' };
      const data = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify(reqBody),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.choices?.[0]?.message?.content;
    } else {
      const data = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 400, system: systemPrompt, messages: [{ role: 'user', content: userContent }] }),
        signal: aiTimeout,
      }).then(r => r.json());
      text = data.content?.[0]?.text;
    }
    if (text) text = text.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '').trim();
    return text ? parseAiJson(text) : null;
  } catch (e) { console.error('[ai] error:', e?.message); return null; }
}

async function callAiForPackage(subject, body) {
  const sys = 'You extract shipping and package delivery information from emails. Respond with JSON only — no explanation, no markdown.\nSchema: {"is_shipping":true,"carrier":"UPS|FedEx|USPS|Amazon|DHL|OnTrac|LaserShip|Pitney Bowes|other","tracking_number":"tracking number or empty string","description":"brief item description","expected_date":"YYYY-MM-DD or empty string"}\nIf the email is not about a package shipment or delivery, respond: {"is_shipping":false}';
  const result = await callAi(sys, `Subject: ${subject}\nBody: ${body.slice(0, 3000)}`);
  if (!result) console.warn('[imap] package AI returned null — check API key/provider');
  return result;
}

async function callAiForBill(subject, body) {
  const sys = 'You extract billing and payment information from emails. Respond with JSON only — no explanation, no markdown.\nSchema: {"is_bill":true,"payee":"company or service name","amount":0.00,"due_date":"YYYY-MM-DD or empty string","recurrence":"monthly|annual|one-time"}\nIf the email is not a bill, statement, or payment notice, respond: {"is_bill":false}';
  return callAi(sys, `Subject: ${subject}\nBody: ${body.slice(0, 3000)}`);
}

// Simple in-memory rate limiter: max 20 requests per IP per minute
const _inboundRateMap = new Map();
setInterval(() => _inboundRateMap.clear(), 60 * 1000);
function inboundRateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const count = (_inboundRateMap.get(ip) || 0) + 1;
  _inboundRateMap.set(ip, count);
  if (count > 20) return res.status(429).json({ error: 'Too many requests' });
  next();
}

app.post('/api/email/inbound', inboundRateLimit, async (req, res) => {
  const secret = db.prepare('SELECT value FROM settings WHERE key=?').get('email_webhook_secret')?.value;
  if (!secret || !safeCompare(req.headers['x-kith-secret'] || '', secret)) {
    return res.status(401).json({ error: secret ? 'Invalid secret' : 'Webhook secret not configured — set it in Settings → Notifications' });
  }

  const { subject, from, body, ics } = req.body || {};
  let event_name = '', event_date = '', event_time = '', recurrence = 'One-time', confidence = 'low';

  if (ics) {
    const events = parseICS(ics);
    if (events.length > 0) {
      const ev = events[0];
      event_name = ev.title;
      event_date = ev.date;
      event_time = ev.time;
      recurrence = ev.recurrence || 'One-time';
      confidence = 'high';
    }
  }

  if (!event_name) {
    const result = await callAiForEvent(subject || '', body || '').catch(() => null);
    if (result?.event_name) {
      event_name = result.event_name;
      event_date = result.event_date || '';
      event_time = result.event_time || 'All day';
      recurrence = result.recurrence || 'One-time';
      confidence = result.confidence || 'medium';
    }
  }

  if (!event_name) event_name = subject || '(Unknown event)';

  // run both AI calls in parallel, then do DB writes synchronously
  const [pkg, bill] = await Promise.all([
    callAiForPackage(subject || '', body || '').catch(() => null),
    callAiForBill(subject || '', body || '').catch(() => null),
  ]);

  db.transaction(() => {
    const inboxDup = db.prepare("SELECT id FROM inbox WHERE subject=? OR (event_name=? AND event_date=? AND event_name!='')").get(subject || '', event_name, event_date);
    if (!inboxDup) {
      db.prepare('INSERT INTO inbox (subject,event_name,event_date,event_time,recurrence,confidence) VALUES (?,?,?,?,?,?)')
        .run(subject || '', event_name, event_date, event_time, recurrence, confidence);
    }
  })();

  if (DELIVERED_RE.test(subject || '')) autoDeliverPackage(pkg, subject || '');
  else if (pkg?.is_shipping) upsertPackage(pkg, subject || '');
  if (PAID_RE.test(subject || '')) autoPayBill(bill, new Date(), String(from || '').slice(0, 200)) || payNamedBill(`${subject || ''} ${bill?.payee || ''}`, new Date(), String(from || '').slice(0, 200));
  else insertBill(bill);

  res.json({ ok: true });
});

// ── Routes: Packages ─────────────────────────────────────────────────────────

app.get('/api/packages', requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM packages WHERE delivered=0 ORDER BY created_at DESC").all();
  res.json(rows.map(r => ({ ...r, photo_url: r.photo_entity ? `/api/packages/${r.id}/photo?mt=${MEDIA_TOKEN}` : '' })));
});

// HA-tracked packages delivered today, with their delivery photos (Packages screen only).
app.get('/api/packages/delivered-today', requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM packages WHERE source='ha' AND delivered=1 AND status='Delivered' AND expected_date=? ORDER BY id DESC").all(localDate());
  res.json(rows.map(r => ({ ...r, photo_url: r.photo_entity ? `/api/packages/${r.id}/photo?mt=${MEDIA_TOKEN}` : '' })));
});

// Delivery photo from Home Assistant (Amazon parcel integration's image entity), proxied so the
// HA token never reaches the browser. An <img> can't send a login header, hence the media token.
app.get('/api/packages/:id/photo', async (req, res) => {
  if (!safeCompare(req.query.mt || '', MEDIA_TOKEN)) return res.status(401).end();
  const row = db.prepare('SELECT photo_entity FROM packages WHERE id=?').get(Number(req.params.id));
  const haUrl = (gs('ha_url') || '').replace(/\/$/, ''); const haToken = gs('ha_token') || '';
  if (!row?.photo_entity || !/^image\.[a-z0-9_]+$/.test(row.photo_entity) || !haUrl || !haToken) return res.status(404).end();
  try {
    const r = await fetch(`${haUrl}/api/image_proxy/${row.photo_entity}`, { headers: { Authorization: `Bearer ${haToken}` }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return res.status(r.status).end();
    res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch { res.status(502).end(); }
});

app.post('/api/packages', requireAuth, (req, res) => {
  const { carrier='', tracking_number='', description='', expected_date='' } = req.body || {};
  if (!description && !tracking_number) return res.status(400).json({ error: 'description or tracking_number required' });
  const row = db.prepare('INSERT INTO packages (carrier,tracking_number,description,expected_date,source_subject) VALUES (?,?,?,?,?) RETURNING *')
    .get(carrier, tracking_number, description, expected_date, '');
  broadcastSSE('packages', { action: 'reload' });
  res.json(row);
});

app.put('/api/packages/:id', requireAuth, (req, res) => {
  const { carrier='', tracking_number='', description='', expected_date='' } = req.body || {};
  const row = db.prepare('UPDATE packages SET carrier=?,tracking_number=?,description=?,expected_date=? WHERE id=? RETURNING *')
    .get(carrier, tracking_number, description, expected_date, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Not found' });
  broadcastSSE('packages', { action: 'reload' });
  res.json(row);
});

app.put('/api/packages/:id/delivered', requireAuth, (req, res) => {
  const row = db.prepare('UPDATE packages SET delivered=1, status=? WHERE id=? RETURNING *')
    .get('delivered', Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Not found' });
  broadcastSSE('packages', { action: 'reload' });
  res.json(row);
});

app.delete('/api/packages/:id', requireAuth, (req, res) => {
  const info = db.prepare('DELETE FROM packages WHERE id=?').run(Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: 'Not found' });
  broadcastSSE('packages', { action: 'reload' });
  res.json({ ok: true });
});

// ── Routes: Recipes ───────────────────────────────────────────────────────────

app.get('/api/recipes', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM recipes ORDER BY name').all());
});

app.post('/api/recipes', requireAuth, (req, res) => {
  const { name, description='', servings=4, prep_time=0, cook_time=0, ingredients='[]', steps='', source_url='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const row = db.prepare('INSERT INTO recipes (name,description,servings,prep_time,cook_time,ingredients,steps,source_url) VALUES (?,?,?,?,?,?,?,?) RETURNING *')
    .get(name.trim(), description, Number(servings)||4, Number(prep_time)||0, Number(cook_time)||0, typeof ingredients==='string'?ingredients:JSON.stringify(ingredients), steps, source_url);
  res.json(row);
});

app.put('/api/recipes/:id', requireAuth, (req, res) => {
  const { name, description='', servings=4, prep_time=0, cook_time=0, ingredients='[]', steps='', source_url='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const row = db.prepare('UPDATE recipes SET name=?,description=?,servings=?,prep_time=?,cook_time=?,ingredients=?,steps=?,source_url=? WHERE id=? RETURNING *')
    .get(name.trim(), description, Number(servings)||4, Number(prep_time)||0, Number(cook_time)||0, typeof ingredients==='string'?ingredients:JSON.stringify(ingredients), steps, source_url, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.delete('/api/recipes/:id', requireAuth, (req, res) => {
  const info = db.prepare('DELETE FROM recipes WHERE id=?').run(Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// ── Routes: Bills ─────────────────────────────────────────────────────────────

app.get('/api/bills', requireAuth, (req, res) => {
  const bills = db.prepare('SELECT * FROM bills WHERE active=1 ORDER BY category, due_day, name').all();
  const now = new Date();
  const cutoff = new Date(now.getFullYear(), now.getMonth() - 13, 1).toISOString().slice(0, 7);
  const payments = db.prepare("SELECT * FROM bill_payments WHERE period >= ?").all(cutoff);
  res.json({ bills, payments });
});

app.post('/api/bills', requireAdmin, (req, res) => {
  const { name, amount=0, due_day=1, due_date='', recurrence='monthly', category='Other', color='#3B82F6', notes='', autopay=0 } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const row = db.prepare('INSERT INTO bills (name,amount,due_day,due_date,recurrence,category,color,notes,autopay) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *')
    .get(name.trim(), Number(amount)||0, Number(due_day)||1, due_date, recurrence, category, color, notes, autopay?1:0);
  reconcileBillPayments();
  res.json(row);
});

app.put('/api/bills/:id', requireAdmin, (req, res) => {
  const { name, amount=0, due_day=1, due_date='', recurrence='monthly', category='Other', color='#3B82F6', notes='', autopay } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const row = db.prepare('UPDATE bills SET name=?,amount=?,due_day=?,due_date=?,recurrence=?,category=?,color=?,notes=?,autopay=COALESCE(?,autopay) WHERE id=? RETURNING *')
    .get(name.trim(), Number(amount)||0, Number(due_day)||1, due_date, recurrence, category, color, notes, autopay===undefined?null:(autopay?1:0), Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Not found' });
  reconcileBillPayments();
  res.json(row);
});

app.delete('/api/bills/:id', requireAdmin, (req, res) => {
  db.prepare('UPDATE bills SET active=0 WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/bills/:id/pay', requireAdmin, (req, res) => {
  const { period } = req.body || {};
  if (!period) return res.status(400).json({ error: 'Period required' });
  db.prepare("INSERT OR IGNORE INTO bill_payments (bill_id, period, paid_by) VALUES (?, ?, 'by hand')").run(Number(req.params.id), period);
  res.json({ ok: true });
});

app.delete('/api/bills/:id/pay/:period', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM bill_payments WHERE bill_id=? AND period=?').run(Number(req.params.id), req.params.period);
  res.json({ ok: true });
});

// ── Routes: Vehicles ──────────────────────────────────────────────────────────

app.get('/api/vehicles', requireAuth, (req, res) => {
  const vehicles = db.prepare('SELECT * FROM vehicles ORDER BY name').all();
  const services = db.prepare('SELECT * FROM vehicle_services ORDER BY name').all();
  const getLatestMiles = db.prepare('SELECT miles FROM vehicle_mileage WHERE vehicle_id=? ORDER BY date DESC, id DESC LIMIT 1');
  res.json(vehicles.map(v => {
    const currentMiles = getLatestMiles.get(v.id)?.miles || 0;
    return {
      ...v,
      current_miles: currentMiles,
      services: services.filter(s => s.vehicle_id === v.id).map(s => computeVehicleServiceStatus(s, currentMiles)),
    };
  }));
});

app.get('/api/vehicles/vin/:vin', requireAuth, async (req, res) => {
  const vin = (req.params.vin || '').trim().toUpperCase();
  if (vin.length !== 17 || !/^[A-Z0-9]{17}$/.test(vin)) return res.status(400).json({ error: 'VIN must be 17 alphanumeric characters' });
  try {
    const data = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/decodevin/${vin}?format=json`).then(r => r.json());
    const get = label => (data.Results || []).find(r => r.Variable === label)?.Value || '';
    const make = get('Make'); const model = get('Model'); const year = get('Model Year');
    if (!make && !model) return res.status(404).json({ error: 'VIN not found' });
    res.json({ make, model, year: parseInt(year) || 0 });
  } catch (e) {
    res.status(500).json({ error: 'VIN decode failed' });
  }
});

app.post('/api/vehicles', requireAdmin, (req, res) => {
  const { name, make='', model='', year=0, color='#3B82F6', notes='', vin='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const row = db.prepare('INSERT INTO vehicles (name,make,model,year,color,notes,vin) VALUES (?,?,?,?,?,?,?) RETURNING *')
    .get(name.trim(), make, model, parseInt(year)||0, color, notes, vin.trim().toUpperCase());
  res.json(row);
});

app.put('/api/vehicles/:id', requireAdmin, (req, res) => {
  const { name, make='', model='', year=0, color='#3B82F6', notes='', vin='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const row = db.prepare('UPDATE vehicles SET name=?,make=?,model=?,year=?,color=?,notes=?,vin=? WHERE id=? RETURNING *')
    .get(name.trim(), make, model, parseInt(year)||0, color, notes, vin.trim().toUpperCase(), Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.delete('/api/vehicles/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM vehicle_services WHERE vehicle_id=?').run(id);
  db.prepare('DELETE FROM vehicles WHERE id=?').run(id);
  res.json({ ok: true });
});

app.post('/api/vehicles/:id/services', requireAdmin, (req, res) => {
  const { name, interval_days=0, interval_miles=0, notes='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const row = db.prepare('INSERT INTO vehicle_services (vehicle_id,name,interval_days,interval_miles,notes) VALUES (?,?,?,?,?) RETURNING *')
    .get(Number(req.params.id), name.trim(), parseInt(interval_days)||0, parseInt(interval_miles)||0, notes);
  res.json(row);
});

app.put('/api/vehicles/:id/services/:sid', requireAdmin, (req, res) => {
  const { name, interval_days=0, interval_miles=0, notes='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const iDays = parseInt(interval_days) || 0;
  const existing = db.prepare('SELECT last_done_date FROM vehicle_services WHERE id=? AND vehicle_id=?').get(Number(req.params.sid), Number(req.params.id));
  if (!existing) return res.status(404).json({ error: 'Not found' });
  let nextDue = '';
  if (iDays > 0 && existing.last_done_date) {
    const d = new Date(existing.last_done_date + 'T00:00:00');
    d.setDate(d.getDate() + iDays);
    nextDue = localDate(d);
  }
  const row = db.prepare('UPDATE vehicle_services SET name=?,interval_days=?,interval_miles=?,notes=?,next_due_date=? WHERE id=? AND vehicle_id=? RETURNING *')
    .get(name.trim(), iDays, parseInt(interval_miles)||0, notes, nextDue, Number(req.params.sid), Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.delete('/api/vehicles/:id/services/:sid', requireAdmin, (req, res) => {
  const info = db.prepare('DELETE FROM vehicle_services WHERE id=? AND vehicle_id=?').run(Number(req.params.sid), Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

app.post('/api/vehicles/:id/services/:sid/done', requireAdmin, (req, res) => {
  const { date, miles=0 } = req.body || {};
  const doneDate = date || localDate();
  const sid = Number(req.params.sid);
  const vid = Number(req.params.id);
  const svc = db.prepare('SELECT * FROM vehicle_services WHERE id=? AND vehicle_id=?').get(sid, vid);
  if (!svc) return res.status(404).json({ error: 'Not found' });
  let nextDue = '';
  if (svc.interval_days > 0) {
    const d = new Date(doneDate + 'T00:00:00');
    d.setDate(d.getDate() + svc.interval_days);
    nextDue = localDate(d);
  }
  const row = db.prepare('UPDATE vehicle_services SET last_done_date=?,last_done_miles=?,next_due_date=? WHERE id=? RETURNING *')
    .get(doneDate, parseInt(miles)||0, nextDue, sid);
  broadcastSSE('vehicles', { action: 'reload' });
  res.json(row);
});

// MPG uses the standard fill-to-fill method: miles driven since the last
// full-tank fill-up, divided by gallons put in at THIS fill-up. Partial
// fill-ups break the chain (no reliable prior full-tank point), so they
// don't get an mpg figure themselves but don't invalidate future ones.
function withMpg(entriesAscending) {
  let lastFullTankMiles = null;
  const out = [];
  for (const e of entriesAscending) {
    let mpg = null;
    if (e.full_tank && e.gallons > 0 && lastFullTankMiles !== null && e.miles > lastFullTankMiles) {
      mpg = Math.round(((e.miles - lastFullTankMiles) / e.gallons) * 10) / 10;
    }
    out.push({ ...e, mpg });
    if (e.full_tank && e.gallons > 0) lastFullTankMiles = e.miles;
  }
  return out;
}

app.get('/api/vehicles/:id/mileage', requireAuth, (req, res) => {
  const ascending = db.prepare('SELECT * FROM vehicle_mileage WHERE vehicle_id=? ORDER BY date ASC, id ASC').all(Number(req.params.id));
  res.json(withMpg(ascending).reverse());
});

app.post('/api/vehicles/:id/mileage', requireAdmin, (req, res) => {
  const { miles, date, note='', gallons=0, cost=0, full_tank=1 } = req.body || {};
  if (!miles || isNaN(Number(miles))) return res.status(400).json({ error: 'miles required' });
  const r = db.prepare('INSERT INTO vehicle_mileage (vehicle_id,miles,date,note,gallons,cost,full_tank) VALUES (?,?,?,?,?,?,?)')
    .run(Number(req.params.id), Number(miles), date || localDate(), note, Number(gallons)||0, Number(cost)||0, full_tank ? 1 : 0);
  res.json(db.prepare('SELECT * FROM vehicle_mileage WHERE id=?').get(r.lastInsertRowid));
});

app.delete('/api/vehicles/:id/mileage/:mid', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM vehicle_mileage WHERE id=? AND vehicle_id=?').run(Number(req.params.mid), Number(req.params.id));
  res.json({ ok: true });
});

// ── Routes: Home ──────────────────────────────────────────────────────────────

function homeDaysUntil(dateStr) {
  if (!dateStr) return null;
  // Diff two calendar dates via UTC-anchored midnights so the result is a pure
  // day count, unaffected by DST and independent of the process's own timezone —
  // "today" is taken from localDate(), which respects the configured Settings timezone.
  const today = new Date(localDate() + 'T00:00:00Z');
  const target = new Date(dateStr + 'T00:00:00Z');
  return Math.round((target - today) / 86400000);
}

function computeConsumable(item) {
  if (!item.last_replaced || !item.interval_days) {
    return { ...item, next_due: null, days_remaining: null, status: 'ok' };
  }
  const next = new Date(item.last_replaced + 'T00:00:00');
  next.setDate(next.getDate() + Number(item.interval_days));
  const nextStr = localDate(next);
  const days = homeDaysUntil(nextStr);
  return { ...item, next_due: nextStr, days_remaining: days, status: days < 0 ? 'overdue' : days <= 7 ? 'due_soon' : 'ok' };
}

async function haGetState(entityId) {
  const haUrl = (gs('ha_url') || '').replace(/\/$/, '');
  const haToken = gs('ha_token') || '';
  if (!entityId || !haUrl || !haToken) return null;
  const r = await fetch(`${haUrl}/api/states/${entityId}`, {
    headers: { 'Authorization': `Bearer ${haToken}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`HA ${r.status} for ${entityId}`);
  return r.json();
}

// If ha_entity_id is set, that live sensor (assumed 0-100% life remaining)
// drives status instead of the interval_days countdown. Falls back to the
// date-based calc if the fetch fails or the entity has no numeric state.
async function computeConsumableLive(item) {
  if (!item.ha_entity_id) return computeConsumable(item);
  try {
    const s = await haGetState(item.ha_entity_id);
    const pct = parseFloat(s?.state);
    if (isNaN(pct)) return computeConsumable(item);
    const status = pct <= 0 ? 'overdue' : pct <= 15 ? 'due_soon' : 'ok';
    return { ...item, next_due: null, ha_pct: pct, days_remaining: status === 'overdue' ? -1 : status === 'due_soon' ? 7 : 999, status };
  } catch {
    return computeConsumable(item);
  }
}

app.get('/api/home/appliances', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM home_appliances ORDER BY CASE WHEN warranty_date=\'\' THEN 1 ELSE 0 END, warranty_date, name').all();
  res.json(rows);
});

app.post('/api/home/appliances', requireAdmin, (req, res) => {
  const { name, location='', purchase_date='', warranty_date='', notes='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const r = db.prepare('INSERT INTO home_appliances (name,location,purchase_date,warranty_date,notes) VALUES (?,?,?,?,?)').run(name.trim(), location, purchase_date, warranty_date, notes);
  res.json(db.prepare('SELECT * FROM home_appliances WHERE id=?').get(r.lastInsertRowid));
});

app.put('/api/home/appliances/:id', requireAdmin, (req, res) => {
  const a = db.prepare('SELECT * FROM home_appliances WHERE id=?').get(Number(req.params.id));
  if (!a) return res.status(404).json({ error: 'Not found' });
  const { name, location, purchase_date, warranty_date, notes } = req.body || {};
  db.prepare('UPDATE home_appliances SET name=?,location=?,purchase_date=?,warranty_date=?,notes=? WHERE id=?')
    .run(name?.trim() || a.name, location ?? a.location, purchase_date ?? a.purchase_date, warranty_date ?? a.warranty_date, notes ?? a.notes, a.id);
  res.json(db.prepare('SELECT * FROM home_appliances WHERE id=?').get(a.id));
});

app.delete('/api/home/appliances/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM home_appliances WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/home/consumables', requireAuth, async (req, res) => {
  const rows = await Promise.all(db.prepare('SELECT * FROM home_consumables').all().map(computeConsumableLive));
  rows.sort((a, b) => {
    if (a.days_remaining === null && b.days_remaining === null) return 0;
    if (a.days_remaining === null) return 1;
    if (b.days_remaining === null) return -1;
    return a.days_remaining - b.days_remaining;
  });
  res.json(rows);
});

app.post('/api/home/consumables', requireAdmin, async (req, res) => {
  const { name, location='', interval_days, last_replaced='', notes='', ha_entity_id='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  if (!ha_entity_id && (!interval_days || Number(interval_days) < 1)) return res.status(400).json({ error: 'interval_days must be at least 1' });
  const r = db.prepare('INSERT INTO home_consumables (name,location,interval_days,last_replaced,notes,ha_entity_id) VALUES (?,?,?,?,?,?)').run(name.trim(), location, Number(interval_days)||90, last_replaced, notes, ha_entity_id.trim());
  res.json(await computeConsumableLive(db.prepare('SELECT * FROM home_consumables WHERE id=?').get(r.lastInsertRowid)));
});

app.put('/api/home/consumables/:id', requireAdmin, async (req, res) => {
  const c = db.prepare('SELECT * FROM home_consumables WHERE id=?').get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found' });
  const { name, location, interval_days, last_replaced, notes, ha_entity_id } = req.body || {};
  if (interval_days != null && (isNaN(Number(interval_days)) || Number(interval_days) < 1))
    return res.status(400).json({ error: 'interval_days must be a positive number' });
  db.prepare('UPDATE home_consumables SET name=?,location=?,interval_days=?,last_replaced=?,notes=?,ha_entity_id=? WHERE id=?')
    .run(name?.trim() || c.name, location ?? c.location, interval_days != null ? Number(interval_days) : c.interval_days, last_replaced ?? c.last_replaced, notes ?? c.notes, ha_entity_id != null ? ha_entity_id.trim() : c.ha_entity_id, c.id);
  res.json(await computeConsumableLive(db.prepare('SELECT * FROM home_consumables WHERE id=?').get(c.id)));
});

app.delete('/api/home/consumables/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM home_consumables WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/home/consumables/:id/replaced', requireAdmin, async (req, res) => {
  const c = db.prepare('SELECT * FROM home_consumables WHERE id=?').get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE home_consumables SET last_replaced=? WHERE id=?').run(localDate(), c.id);
  res.json(await computeConsumableLive(db.prepare('SELECT * FROM home_consumables WHERE id=?').get(c.id)));
});

// ── Home: Maintenance ─────────────────────────────────────────────────────────

function computeMaintenance(item) {
  const todayStr = localDate();
  const thisYear = Number(todayStr.slice(0, 4));
  const thisMonth = Number(todayStr.slice(5, 7));
  const doneThisYear = item.last_done && item.last_done.startsWith(String(thisYear));
  let status, nextDue;
  if (doneThisYear) {
    status = 'done_this_year';
    nextDue = `${thisYear + 1}-${String(item.month).padStart(2, '0')}-01`;
  } else if (item.month < thisMonth) {
    status = 'overdue';
    nextDue = `${thisYear}-${String(item.month).padStart(2, '0')}-01`;
  } else if (item.month === thisMonth) {
    status = 'due_this_month';
    nextDue = `${thisYear}-${String(item.month).padStart(2, '0')}-01`;
  } else {
    status = 'upcoming';
    nextDue = `${thisYear}-${String(item.month).padStart(2, '0')}-01`;
  }
  return { ...item, next_due: nextDue, days_remaining: homeDaysUntil(nextDue), status };
}

app.get('/api/home/maintenance', requireAuth, (req, res) => {
  const statusOrder = { overdue: 0, due_this_month: 1, upcoming: 2, done_this_year: 3 };
  const rows = db.prepare('SELECT * FROM home_maintenance ORDER BY month').all().map(computeMaintenance);
  rows.sort((a, b) => (statusOrder[a.status] ?? 4) - (statusOrder[b.status] ?? 4) || a.month - b.month);
  res.json(rows);
});

app.post('/api/home/maintenance', requireAdmin, (req, res) => {
  const { name, month, notes = '' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const m = parseInt(month);
  if (!m || m < 1 || m > 12) return res.status(400).json({ error: 'month must be 1–12' });
  const r = db.prepare('INSERT INTO home_maintenance (name,month,notes) VALUES (?,?,?)').run(name.trim(), m, notes);
  res.json(computeMaintenance(db.prepare('SELECT * FROM home_maintenance WHERE id=?').get(r.lastInsertRowid)));
});

app.put('/api/home/maintenance/:id', requireAdmin, (req, res) => {
  const item = db.prepare('SELECT * FROM home_maintenance WHERE id=?').get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Not found' });
  const { name, month, notes } = req.body || {};
  const m = month != null ? parseInt(month) : item.month;
  if (m < 1 || m > 12) return res.status(400).json({ error: 'month must be 1–12' });
  db.prepare('UPDATE home_maintenance SET name=?,month=?,notes=? WHERE id=?').run(name?.trim() || item.name, m, notes ?? item.notes, item.id);
  res.json(computeMaintenance(db.prepare('SELECT * FROM home_maintenance WHERE id=?').get(item.id)));
});

app.delete('/api/home/maintenance/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM home_maintenance WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/home/maintenance/:id/done', requireAdmin, (req, res) => {
  const item = db.prepare('SELECT * FROM home_maintenance WHERE id=?').get(Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE home_maintenance SET last_done=? WHERE id=?').run(localDate(), item.id);
  res.json(computeMaintenance(db.prepare('SELECT * FROM home_maintenance WHERE id=?').get(item.id)));
});

// Computes due status for a vehicle service from BOTH date and mileage
// intervals (whichever is more urgent wins) — mirrors computePetRecord below.
function computeVehicleServiceStatus(svc, currentMiles) {
  let dateDays = null;
  if (svc.next_due_date) dateDays = homeDaysUntil(svc.next_due_date);

  let milesRemaining = null;
  let next_due_miles = 0;
  if (svc.interval_miles > 0 && svc.last_done_miles > 0) {
    next_due_miles = svc.last_done_miles + svc.interval_miles;
    if (currentMiles > 0) milesRemaining = next_due_miles - currentMiles;
  }

  // Roughly normalize miles-remaining to a "days-equivalent" so we can compare
  // urgency against a date-based interval — assumes ~35 miles/day average.
  const milesAsDays = milesRemaining === null ? null : Math.round(milesRemaining / 35);

  const candidates = [dateDays, milesAsDays].filter(d => d !== null);
  if (!candidates.length) return { ...svc, next_due_miles, miles_remaining: milesRemaining, status: 'ok', due_reason: null, days_remaining: null };

  const days = Math.min(...candidates);
  const due_reason = dateDays !== null && milesAsDays !== null
    ? (dateDays <= milesAsDays ? 'date' : 'miles')
    : (dateDays !== null ? 'date' : 'miles');
  const status = days < 0 ? 'overdue' : days <= 30 ? 'due_soon' : 'ok';
  return { ...svc, next_due_miles, miles_remaining: milesRemaining, status, due_reason, days_remaining: days };
}

// ── Pets ──────────────────────────────────────────────────────────────────────

function computePetRecord(r) {
  let next_due = r.next_due || '';
  if (r.interval_days > 0 && r.last_done) {
    const next = new Date(r.last_done + 'T00:00:00');
    next.setDate(next.getDate() + Number(r.interval_days));
    next_due = localDate(next);
  }
  if (!next_due) return { ...r, next_due: '', days_remaining: null, status: 'ok' };
  const days = homeDaysUntil(next_due);
  return { ...r, next_due, days_remaining: days, status: days < 0 ? 'overdue' : days <= 30 ? 'due_soon' : 'ok' };
}

app.get('/api/pets', requireAuth, (req, res) => {
  const pets = db.prepare('SELECT * FROM pets ORDER BY name').all();
  const getRecords = db.prepare('SELECT * FROM pet_records WHERE pet_id=? ORDER BY type, name');
  res.json(pets.map(p => ({ ...p, records: getRecords.all(p.id).map(computePetRecord) })));
});

app.post('/api/pets', requireAuth, (req, res) => {
  const { name, species='', breed='', birthday='', vet_name='', vet_phone='', color='#FF9500', notes='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const r = db.prepare('INSERT INTO pets (name,species,breed,birthday,vet_name,vet_phone,color,notes) VALUES (?,?,?,?,?,?,?,?)').run(name.trim(), species, breed, birthday, vet_name, vet_phone, color, notes);
  res.json({ ...db.prepare('SELECT * FROM pets WHERE id=?').get(r.lastInsertRowid), records: [] });
});

app.put('/api/pets/:id', requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM pets WHERE id=?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Not found' });
  const { name, species, breed, birthday, vet_name, vet_phone, color, notes } = req.body || {};
  db.prepare('UPDATE pets SET name=?,species=?,breed=?,birthday=?,vet_name=?,vet_phone=?,color=?,notes=? WHERE id=?')
    .run(name?.trim()||p.name, species??p.species, breed??p.breed, birthday??p.birthday, vet_name??p.vet_name, vet_phone??p.vet_phone, color??p.color, notes??p.notes, p.id);
  res.json(db.prepare('SELECT * FROM pets WHERE id=?').get(p.id));
});

app.delete('/api/pets/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM pet_records WHERE pet_id=?').run(Number(req.params.id));
  db.prepare('DELETE FROM pets WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/pets/:id/records', requireAuth, (req, res) => {
  const { type='vaccine', name, last_done='', interval_days=0, next_due='', notes='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const r = db.prepare('INSERT INTO pet_records (pet_id,type,name,last_done,interval_days,next_due,notes) VALUES (?,?,?,?,?,?,?)').run(Number(req.params.id), type, name.trim(), last_done, Number(interval_days)||0, next_due, notes);
  res.json(computePetRecord(db.prepare('SELECT * FROM pet_records WHERE id=?').get(r.lastInsertRowid)));
});

app.put('/api/pets/:id/records/:rid', requireAuth, (req, res) => {
  const r = db.prepare('SELECT * FROM pet_records WHERE id=? AND pet_id=?').get(Number(req.params.rid), Number(req.params.id));
  if (!r) return res.status(404).json({ error: 'Not found' });
  const { type, name, last_done, interval_days, next_due, notes } = req.body || {};
  db.prepare('UPDATE pet_records SET type=?,name=?,last_done=?,interval_days=?,next_due=?,notes=? WHERE id=?')
    .run(type??r.type, name?.trim()||r.name, last_done??r.last_done, interval_days!=null?Number(interval_days):r.interval_days, next_due??r.next_due, notes??r.notes, r.id);
  res.json(computePetRecord(db.prepare('SELECT * FROM pet_records WHERE id=?').get(r.id)));
});

app.delete('/api/pets/:id/records/:rid', requireAuth, (req, res) => {
  db.prepare('DELETE FROM pet_records WHERE id=? AND pet_id=?').run(Number(req.params.rid), Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/pets/:id/records/:rid/done', requireAuth, (req, res) => {
  const r = db.prepare('SELECT * FROM pet_records WHERE id=? AND pet_id=?').get(Number(req.params.rid), Number(req.params.id));
  if (!r) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE pet_records SET last_done=? WHERE id=?').run(localDate(), r.id);
  res.json(computePetRecord(db.prepare('SELECT * FROM pet_records WHERE id=?').get(r.id)));
});

// ── Contacts ──────────────────────────────────────────────────────────────────

app.get('/api/contacts', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM contacts ORDER BY category, name').all());
});

app.post('/api/contacts', requireAdmin, (req, res) => {
  const { name, role='', category='Other', phone='', email='', notes='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
  const r = db.prepare('INSERT INTO contacts (name,role,category,phone,email,notes) VALUES (?,?,?,?,?,?)').run(name.trim(), role, category, phone, email, notes);
  res.json(db.prepare('SELECT * FROM contacts WHERE id=?').get(r.lastInsertRowid));
});

app.put('/api/contacts/:id', requireAdmin, (req, res) => {
  const c = db.prepare('SELECT * FROM contacts WHERE id=?').get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found' });
  const { name, role, category, phone, email, notes } = req.body || {};
  db.prepare('UPDATE contacts SET name=?,role=?,category=?,phone=?,email=?,notes=? WHERE id=?')
    .run(name?.trim()||c.name, role??c.role, category??c.category, phone??c.phone, email??c.email, notes??c.notes, c.id);
  res.json(db.prepare('SELECT * FROM contacts WHERE id=?').get(c.id));
});

app.delete('/api/contacts/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM contacts WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ── Routes: Budget ────────────────────────────────────────────────────────────

app.get('/api/budget', requireAuth, (req, res) => {
  const categories = db.prepare('SELECT * FROM budget_categories ORDER BY name').all();
  const now = new Date();
  const monthStart = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-01`;
  const monthEnd = db.prepare(`SELECT date(?, '+1 month', '-1 day') as d`).get(monthStart).d;
  const entries = db.prepare('SELECT * FROM budget_entries WHERE date >= ? AND date <= ? ORDER BY date DESC').all(monthStart, monthEnd);
  res.json({ categories, entries });
});

app.post('/api/budget/categories', requireAdmin, (req, res) => {
  const { name, monthly_budget=0, color='#3B82F6' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const r = db.prepare('INSERT INTO budget_categories (name,monthly_budget,color) VALUES (?,?,?)').run(name.trim(), Number(monthly_budget)||0, color);
  res.json(db.prepare('SELECT * FROM budget_categories WHERE id=?').get(r.lastInsertRowid));
});

app.put('/api/budget/categories/:id', requireAdmin, (req, res) => {
  const c = db.prepare('SELECT * FROM budget_categories WHERE id=?').get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found' });
  const { name, monthly_budget, color } = req.body || {};
  db.prepare('UPDATE budget_categories SET name=?,monthly_budget=?,color=? WHERE id=?')
    .run(name?.trim()||c.name, monthly_budget!=null?Number(monthly_budget):c.monthly_budget, color??c.color, c.id);
  res.json(db.prepare('SELECT * FROM budget_categories WHERE id=?').get(c.id));
});

app.delete('/api/budget/categories/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM budget_entries WHERE category_id=?').run(Number(req.params.id));
  db.prepare('DELETE FROM budget_categories WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/budget/entries', requireAdmin, (req, res) => {
  const { category_id, amount, note='', date } = req.body || {};
  if (!category_id || !amount || isNaN(Number(amount))) return res.status(400).json({ error: 'category_id and amount required' });
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  const r = db.prepare('INSERT INTO budget_entries (category_id,amount,note,date) VALUES (?,?,?,?)').run(Number(category_id), Number(amount), note, date || localDate());
  res.json(db.prepare('SELECT * FROM budget_entries WHERE id=?').get(r.lastInsertRowid));
});

app.delete('/api/budget/entries/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM budget_entries WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

function parseCSV(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter(l => l.trim());
  const parseRow = line => {
    const cols = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') { if (inQ && line[i+1] === '"') { cur += '"'; i++; } else inQ = !inQ; }
      else if (c === ',' && !inQ) { cols.push(cur); cur = ''; }
      else cur += c;
    }
    cols.push(cur);
    return cols.map(s => s.trim());
  };
  if (!lines.length) return { headers: [], rows: [] };
  const headers = parseRow(lines[0]);
  const rows = lines.slice(1).map(l => parseRow(l));
  return { headers, rows };
}

function detectFormat(headers) {
  const h = headers.map(s => s.toLowerCase());
  if (h.some(s => s.includes('transaction date') || s.includes('post date'))) return 'chase';
  if (h.some(s => s === 'charge' || s.includes('debit'))) return 'amex';
  return 'generic';
}

function normalizeRows(headers, rows, format) {
  const h = headers.map(s => s.toLowerCase());
  const idx = name => h.findIndex(s => s.includes(name));
  let dateIdx, descIdx, amtIdx;
  if (format === 'chase') {
    dateIdx = idx('transaction date') !== -1 ? idx('transaction date') : idx('post date');
    descIdx = idx('description');
    amtIdx  = idx('amount');
  } else if (format === 'amex') {
    dateIdx = idx('date');
    descIdx = idx('description');
    amtIdx  = idx('amount') !== -1 ? idx('amount') : idx('charge');
  } else {
    dateIdx = h.findIndex(s => s.includes('date'));
    descIdx = h.findIndex(s => s.includes('desc') || s.includes('memo') || s.includes('name'));
    amtIdx  = h.findIndex(s => s.includes('amount') || s.includes('charge') || s.includes('debit'));
    if (descIdx === -1) descIdx = (dateIdx === 0) ? 1 : 0;
  }
  const today = new Date();
  const curMonth = today.getMonth();
  const curYear = today.getFullYear();
  const out = [];
  let skipped = 0;
  for (const row of rows) {
    if (!row.length || row.every(c => !c)) continue;
    const rawDate = dateIdx >= 0 ? row[dateIdx] : '';
    const rawAmt  = amtIdx >= 0 ? row[amtIdx] : '';
    const rawDesc = descIdx >= 0 ? row[descIdx] : '';
    if (!rawDate || !rawAmt) continue;
    // Parse date — handle MM/DD/YYYY and YYYY-MM-DD
    let d;
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) d = new Date(rawDate + 'T12:00:00');
    else {
      const parts = rawDate.split(/[\/\-]/);
      if (parts.length === 3) {
        if (parts[0].length === 4) d = new Date(`${parts[0]}-${parts[1].padStart(2,'0')}-${parts[2].padStart(2,'0')}T12:00:00`);
        else d = new Date(`${parts[2]}-${parts[0].padStart(2,'0')}-${parts[1].padStart(2,'0')}T12:00:00`);
      }
    }
    if (!d || isNaN(d)) continue;
    if (d.getMonth() !== curMonth || d.getFullYear() !== curYear) { skipped++; continue; }
    const dateStr = localDate(d);
    let amt = parseFloat(rawAmt.replace(/[$,\s]/g, ''));
    if (isNaN(amt) || amt === 0) continue;
    // Negative = spending for all formats; positive = credit/payment (skip)
    if (amt > 0) continue;
    amt = Math.abs(amt);
    out.push({ date: dateStr, note: rawDesc, amount: amt });
  }
  return { rows: out, skipped };
}

app.post('/api/budget/import/preview', requireAdmin, (req, res) => {
  const { csv } = req.body || {};
  if (!csv) return res.status(400).json({ error: 'csv required' });
  const { headers, rows } = parseCSV(csv);
  if (!headers.length) return res.status(400).json({ error: 'Empty CSV' });
  const detected = detectFormat(headers);
  const { rows: normalized, skipped } = normalizeRows(headers, rows, detected);
  res.json({ headers, sample: normalized.slice(0, 5), all: normalized, detected, total: normalized.length, skipped });
});

app.post('/api/budget/import/confirm', requireAdmin, (req, res) => {
  const { rows, category_id } = req.body || {};
  if (!Array.isArray(rows) || !category_id) return res.status(400).json({ error: 'rows and category_id required' });
  const validRows = rows.filter(r => {
    const amt = Number(r.amount);
    return !isNaN(amt) && /^\d{4}-\d{2}-\d{2}$/.test(r.date || '');
  });
  if (validRows.length === 0) return res.status(400).json({ error: 'No valid rows (each needs numeric amount and YYYY-MM-DD date)' });
  const ins = db.prepare('INSERT INTO budget_entries (category_id,amount,note,date) VALUES (?,?,?,?)');
  const insert = db.transaction(list => { for (const r of list) ins.run(Number(category_id), Number(r.amount), r.note||'', r.date); });
  insert(validRows);
  res.json({ imported: validRows.length });
});

// ── Routes: Messages ──────────────────────────────────────────────────────────

app.get('/api/messages', requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM messages WHERE expires_at > datetime('now') ORDER BY created_at DESC").all();
  res.json(rows);
});

app.post('/api/messages', requireAuth, (req, res) => {
  const { text, author='', member_id=null, expiry_preset='4h', expires_at: clientExpiry } = req.body || {};
  if (!text?.trim()) return res.status(400).json({ error: 'text required' });
  let expires_at;
  if (clientExpiry) {
    // Normalize ISO string → SQLite UTC datetime so client-side `.replace(' ','T')+'Z'` parsing works
    const dt = new Date(clientExpiry);
    const pad = n => String(n).padStart(2, '0');
    expires_at = isNaN(dt.getTime())
      ? db.prepare(`SELECT datetime('now', '+4 hours') as t`).get().t
      : `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth()+1)}-${pad(dt.getUTCDate())} ${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}:${pad(dt.getUTCSeconds())}`;
  } else if (expiry_preset === 'eod') {
    expires_at = db.prepare(`SELECT datetime('now', 'start of day', '+1 day') as t`).get().t;
  } else if (expiry_preset === 'tomorrow') {
    expires_at = db.prepare(`SELECT datetime('now', 'start of day', '+2 days') as t`).get().t;
  } else {
    const offset = expiry_preset === '1h' ? '+1 hour' : '+4 hours';
    expires_at = db.prepare(`SELECT datetime('now', ?) as t`).get(offset).t;
  }
  const row = db.prepare('INSERT INTO messages (text,author,member_id,expires_at) VALUES (?,?,?,?) RETURNING *')
    .get(text.trim(), author, member_id || null, expires_at);
  broadcastSSE('messages', { action: 'reload' });
  res.json(row);
});

app.delete('/api/messages/:id', requireAuth, (req, res) => {
  const info = db.prepare('DELETE FROM messages WHERE id=?').run(Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: 'Not found' });
  broadcastSSE('messages', { action: 'reload' });
  res.json({ ok: true });
});

// ── Email reminders ───────────────────────────────────────────────────────────

function esc(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

async function sendEmail(subject, html, text) {
  const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const apiKey = g('resend_api_key');
  const from   = g('resend_from');
  const to     = g('email_to');
  if (!apiKey) throw new Error('Resend API key not set — add it in Settings → Email Reminders');
  if (!from)   throw new Error('From address not set — add it in Settings → Email Reminders');
  if (!to)     throw new Error('Recipient address not set — add it in Settings → Email Reminders');
  const payload = { from, to, subject, html };
  if (text) payload.text = text;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `Resend error ${res.status}`);
  }
}

function getOrCreateUnsubToken() {
  let token = db.prepare("SELECT value FROM settings WHERE key='email_unsubscribe_token'").get()?.value;
  if (!token) {
    token = require('crypto').randomBytes(20).toString('hex');
    db.prepare("INSERT INTO settings (key,value) VALUES ('email_unsubscribe_token',?)").run(token);
  }
  return token;
}

function emailBase(title, subtitle, body, unsubUrl) {
  const ft = unsubUrl
    ? `Kith — your self-hosted family dashboard &nbsp;·&nbsp; <a href="${unsubUrl}" style="color:#8E8E93;text-decoration:underline">Unsubscribe</a>`
    : `Kith — your self-hosted family dashboard`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f5f5f7;margin:0;padding:24px}
    .wrap{max-width:560px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)}
    .hd{background:#1C1C1E;padding:24px 28px}
    .hd h1{color:#fff;margin:0;font-size:22px;font-weight:700;letter-spacing:-.03em}
    .hd p{color:rgba(255,255,255,.55);margin:4px 0 0;font-size:13px}
    .bd{padding:24px 28px}
    .day{font-size:11px;font-weight:700;color:#8E8E93;text-transform:uppercase;letter-spacing:.06em;margin:20px 0 8px}
    .day:first-child{margin-top:0}
    .ev{display:flex;align-items:center;gap:10px;padding:10px 14px;background:#F2F2F7;border-radius:10px;margin-bottom:6px}
    .ev-dot{width:8px;height:8px;border-radius:50%;background:#007AFF;flex-shrink:0}
    .ev-name{font-size:14px;font-weight:600;color:#1C1C1E}
    .ev-time{font-size:12px;color:#8E8E93;margin-left:auto}
    .chore{padding:8px 14px;border-bottom:1px solid #F2F2F7;font-size:13px;color:#3C3C43;display:flex;gap:8px;align-items:center}
    .chore:last-child{border-bottom:none}
    .chore-pts{font-size:11px;color:#FF9500;margin-left:auto}
    .empty{font-size:14px;color:#8E8E93;font-style:italic;padding:10px 0}
    .ft{padding:16px 28px;background:#F2F2F7;font-size:11px;color:#8E8E93;text-align:center}
  </style></head><body>
  <div class="wrap">
    <div class="hd"><h1>${title}</h1><p>${subtitle}</p></div>
    <div class="bd">${body}</div>
    <div class="ft">${ft}</div>
  </div></body></html>`;
}

app.post('/api/email/test', requireAdmin, async (req, res) => {
  try {
    await sendEmail(
      'Kith — Test Email',
      emailBase('Email is working!', new Date().toDateString(), '<p style="font-size:15px;color:#1C1C1E">Your Kith email reminders are configured correctly.</p>'),
      'Kith — Test Email\n\nYour Kith email reminders are configured correctly.'
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/email/unsubscribe', (req, res) => {
  const stored = db.prepare("SELECT value FROM settings WHERE key='email_unsubscribe_token'").get()?.value;
  if (!stored || !safeCompare(String(req.query.t || ''), stored)) {
    return res.status(400).send('<html><body style="font-family:sans-serif;padding:40px;text-align:center"><h2>Invalid link</h2><p>This unsubscribe link is not valid.</p></body></html>');
  }
  // Confirmation page — actual unsubscribe requires a POST to prevent link-scanner auto-trigger
  res.send(`<html><body style="font-family:-apple-system,sans-serif;padding:48px 24px;text-align:center;background:#f5f5f7"><div style="max-width:400px;margin:0 auto;background:#fff;border-radius:16px;padding:36px;box-shadow:0 2px 12px rgba(0,0,0,.08)"><h2 style="margin:0 0 12px;font-size:22px">Unsubscribe from Kith emails?</h2><p style="color:#666;margin:0 0 24px">You will no longer receive daily or weekly email reminders.</p><form method="POST" action="/api/email/unsubscribe"><input type="hidden" name="t" value="${req.query.t}"><button type="submit" style="background:#FF3B30;color:#fff;border:none;padding:12px 28px;border-radius:10px;font-size:15px;cursor:pointer">Yes, unsubscribe</button></form><p style="color:#999;font-size:13px;margin-top:16px">You can re-enable in Settings → Email Reminders.</p></div></body></html>`);
});

// The confirmation page posts a plain HTML form, so this route needs the
// urlencoded parser (only express.json() is global): without it every
// "Yes, unsubscribe" click said "Invalid link".
app.post('/api/email/unsubscribe', express.urlencoded({ extended: false, limit: '1kb' }), (req, res) => {
  const stored = db.prepare("SELECT value FROM settings WHERE key='email_unsubscribe_token'").get()?.value;
  const t = String(req.body?.t || req.query.t || '');
  if (!stored || !safeCompare(t, stored)) {
    return res.status(400).send('<html><body style="font-family:sans-serif;padding:40px;text-align:center"><h2>Invalid link</h2><p>This unsubscribe link is not valid.</p></body></html>');
  }
  const upd = db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)');
  upd.run('daily_summary_enabled', '0');
  upd.run('weekly_digest_enabled', '0');
  res.send('<html><body style="font-family:-apple-system,sans-serif;padding:48px 24px;text-align:center;background:#f5f5f7"><div style="max-width:400px;margin:0 auto;background:#fff;border-radius:16px;padding:36px;box-shadow:0 2px 12px rgba(0,0,0,.08)"><h2 style="margin:0 0 12px;font-size:22px">Unsubscribed</h2><p style="color:#666;margin:0 0 20px">You will no longer receive email reminders from Kith.</p><p style="color:#999;font-size:13px">You can re-enable them any time in Settings → Email Reminders.</p></div></body></html>');
});

// Daily summary — configurable time, fires every minute and checks
let _dailySummarySentDate = '';
cron.schedule('* * * * *', async () => {
  const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  if (g('daily_summary_enabled') !== '1') return;

  const configTime = g('daily_summary_time') || '07:00';
  const now = new Date();
  const { hour: nowHour, minute: nowMin } = localHM(now);
  const nowHHMM = `${String(nowHour).padStart(2,'0')}:${String(nowMin).padStart(2,'0')}`;
  const today = localDate(now);
  if (nowHHMM !== configTime || _dailySummarySentDate === today) return;
  _dailySummarySentDate = today;

  const events = db.prepare("SELECT * FROM events WHERE date=? ORDER BY time").all(today);
  const chores = db.prepare("SELECT * FROM chores WHERE status IN ('due','overdue') AND done=0").all();
  const dayAbbr = localWeekday(now, 'short');
  const meal   = db.prepare("SELECT meal FROM meals WHERE day=?").get(dayAbbr)?.meal || '';

  if (!events.length && !chores.length && !meal) return;

  const dow = localWeekday(now, 'long');
  const dateLabel = now.toLocaleDateString('en-US', { month:'long', day:'numeric', year:'numeric', timeZone: getTimezone() });

  let html = '', text = `Kith — ${dow}, ${dateLabel}\n\n`;

  html += `<div class="day">Today's Events</div>`;
  text += `TODAY'S EVENTS\n`;
  if (events.length) {
    html += events.map(e => `<div class="ev"><div class="ev-dot"></div><div class="ev-name">${esc(e.title)}</div><div class="ev-time">${esc(e.time||'')}</div></div>`).join('');
    text += events.map(e => `• ${e.title}${e.time && e.time !== 'All day' ? ' — ' + e.time : ''}`).join('\n') + '\n';
  } else {
    html += `<div class="empty">Nothing scheduled today</div>`;
    text += 'Nothing scheduled today\n';
  }

  if (chores.length) {
    html += `<div class="day">Chores Due</div><div style="background:#F2F2F7;border-radius:10px;overflow:hidden">`;
    html += chores.map(c => `<div class="chore">☐ ${esc(c.name)}<span class="chore-pts">${esc(c.points)}★</span></div>`).join('');
    html += `</div>`;
    text += `\nCHORES DUE\n${chores.map(c => `• ${c.name}`).join('\n')}\n`;
  }

  if (meal) {
    html += `<div class="day">Today's Meal</div><div class="ev"><div class="ev-name">${esc(meal)}</div></div>`;
    text += `\nTODAY'S MEAL\n${meal}\n`;
  }

  const unsubToken = getOrCreateUnsubToken();
  const kithUrl = g('kith_url');
  const unsubUrl = kithUrl ? `${kithUrl.replace(/\/$/, '')}/api/email/unsubscribe?t=${unsubToken}` : null;
  if (unsubUrl) text += `\nUnsubscribe: ${unsubUrl}`;

  try {
    await sendEmail(`Kith — ${dow}, ${dateLabel}`, emailBase(`${dow}, ${dateLabel}`, 'Your daily summary', html, unsubUrl), text);
  } catch (e) {
    console.error('[email] daily summary failed:', e.message);
  }
}, { timezone: getTimezone() });

// Weekly digest — Sunday at 6pm (only if there's something to report)
cron.schedule('0 18 * * 0', async () => {
  const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  if (g('weekly_digest_enabled') !== '1') return;

  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() + i);
    return { iso: localDate(d), label: d.toLocaleDateString('en-US', { weekday:'long', month:'short', day:'numeric', timeZone: getTimezone() }) };
  });

  let html = '', text = 'YOUR WEEK AHEAD\n\n';
  let hasAny = false;
  for (const { iso, label } of days) {
    const evs = db.prepare("SELECT * FROM events WHERE date=? ORDER BY time").all(iso);
    if (!evs.length) continue;
    hasAny = true;
    html += `<div class="day">${label}</div>`;
    html += evs.map(e => `<div class="ev"><div class="ev-dot"></div><div class="ev-name">${esc(e.title)}</div><div class="ev-time">${esc(e.time||'')}</div></div>`).join('');
    text += `${label.toUpperCase()}\n${evs.map(e => `• ${e.title}${e.time && e.time !== 'All day' ? ' — ' + e.time : ''}`).join('\n')}\n\n`;
  }

  const chores = db.prepare("SELECT * FROM chores WHERE done=0").all();
  if (!hasAny && !chores.length) return;

  if (chores.length) {
    html += `<div class="day">Recurring Chores This Week</div><div style="background:#F2F2F7;border-radius:10px;overflow:hidden">`;
    html += chores.slice(0, 8).map(c => `<div class="chore">☐ ${esc(c.name)}<span class="chore-pts">${esc(c.points)}★</span></div>`).join('');
    html += `</div>`;
    text += `CHORES\n${chores.slice(0, 8).map(c => `• ${c.name}`).join('\n')}\n`;
  }

  const unsubToken = getOrCreateUnsubToken();
  const kithUrl = g('kith_url');
  const unsubUrl = kithUrl ? `${kithUrl.replace(/\/$/, '')}/api/email/unsubscribe?t=${unsubToken}` : null;
  if (unsubUrl) text += `\nUnsubscribe: ${unsubUrl}`;

  const range = `${days[0].label} – ${days[6].label}`;
  try {
    await sendEmail(`Kith — Week of ${days[0].label}`, emailBase('Your Week Ahead', range, html, unsubUrl), text);
  } catch (e) {
    console.error('[email] weekly digest failed:', e.message);
  }
}, { timezone: getTimezone() });

// ── Routes: Emergency info ────────────────────────────────────────────────────
app.get('/api/emergency', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT key,value FROM emergency_info').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value || '';
  res.json(out);
});
const EMERGENCY_KEYS = new Set(['gas_shutoff','water_shutoff','electric_shutoff','insurance_company','policy_number','insurance_phone','doctor_name','doctor_phone','medical_notes','extra_notes']);
app.put('/api/emergency', requireAdmin, (req, res) => {
  const body = req.body || {};
  const ins = db.prepare('INSERT INTO emergency_info (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  for (const [k, v] of Object.entries(body)) {
    if (EMERGENCY_KEYS.has(k)) ins.run(k, String(v ?? ''));
  }
  const rows = db.prepare('SELECT key,value FROM emergency_info').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value || '';
  res.json(out);
});

// ── Routes: Subscriptions ─────────────────────────────────────────────────────
app.get('/api/subscriptions', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM subscriptions ORDER BY active DESC, name').all());
});
app.post('/api/subscriptions', requireAdmin, (req, res) => {
  const { name, amount=0, billing_cycle='monthly', next_billing='', category='Other', color='#5856D6', active=1, trial_ends='', notes='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const r = db.prepare('INSERT INTO subscriptions (name,amount,billing_cycle,next_billing,category,color,active,trial_ends,notes) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(name.trim(), Number(amount)||0, billing_cycle, next_billing, category, color, active?1:0, trial_ends, notes);
  res.json(db.prepare('SELECT * FROM subscriptions WHERE id=?').get(r.lastInsertRowid));
});
app.put('/api/subscriptions/:id', requireAdmin, (req, res) => {
  const s = db.prepare('SELECT * FROM subscriptions WHERE id=?').get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'Not found' });
  const { name, amount, billing_cycle, next_billing, category, color, active, trial_ends, notes } = req.body || {};
  db.prepare('UPDATE subscriptions SET name=?,amount=?,billing_cycle=?,next_billing=?,category=?,color=?,active=?,trial_ends=?,notes=? WHERE id=?')
    .run(name?.trim()||s.name, amount!=null?Number(amount):s.amount, billing_cycle??s.billing_cycle, next_billing??s.next_billing, category??s.category, color??s.color, active!=null?(active?1:0):s.active, trial_ends??s.trial_ends, notes??s.notes, s.id);
  res.json(db.prepare('SELECT * FROM subscriptions WHERE id=?').get(s.id));
});
app.delete('/api/subscriptions/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM subscriptions WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ── Routes: Home repairs ──────────────────────────────────────────────────────
app.get('/api/home/repairs', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM home_repairs ORDER BY date DESC, id DESC').all());
});
app.post('/api/home/repairs', requireAdmin, (req, res) => {
  const { title, description='', date='', cost=0, contractor='', category='Other', warranty_until='' } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'title required' });
  const r = db.prepare('INSERT INTO home_repairs (title,description,date,cost,contractor,category,warranty_until) VALUES (?,?,?,?,?,?,?)')
    .run(title.trim(), description, date, Number(cost)||0, contractor, category, warranty_until);
  res.json(db.prepare('SELECT * FROM home_repairs WHERE id=?').get(r.lastInsertRowid));
});
app.put('/api/home/repairs/:id', requireAdmin, (req, res) => {
  const x = db.prepare('SELECT * FROM home_repairs WHERE id=?').get(Number(req.params.id));
  if (!x) return res.status(404).json({ error: 'Not found' });
  const { title, description, date, cost, contractor, category, warranty_until } = req.body || {};
  db.prepare('UPDATE home_repairs SET title=?,description=?,date=?,cost=?,contractor=?,category=?,warranty_until=? WHERE id=?')
    .run(title?.trim()||x.title, description??x.description, date??x.date, cost!=null?Number(cost):x.cost, contractor??x.contractor, category??x.category, warranty_until??x.warranty_until, x.id);
  res.json(db.prepare('SELECT * FROM home_repairs WHERE id=?').get(x.id));
});
app.delete('/api/home/repairs/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM home_repairs WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ── Routes: Member health ─────────────────────────────────────────────────────
app.get('/api/members/:id/health', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const member = db.prepare('SELECT id FROM family_members WHERE id=?').get(id);
  if (!member) return res.status(404).json({ error: 'Member not found' });
  const row = db.prepare('SELECT * FROM member_health WHERE member_id=?').get(id);
  res.json(row || {});
});
app.put('/api/members/:id/health', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { blood_type='', allergies='', medications='', conditions='', doctor_name='', doctor_phone='', insurance_provider='', insurance_id='', notes='' } = req.body || {};
  const existing = db.prepare('SELECT * FROM member_health WHERE member_id=?').get(id);
  if (existing) {
    db.prepare("UPDATE member_health SET blood_type=?,allergies=?,medications=?,conditions=?,doctor_name=?,doctor_phone=?,insurance_provider=?,insurance_id=?,notes=?,updated_at=datetime('now') WHERE member_id=?")
      .run(blood_type, allergies, medications, conditions, doctor_name, doctor_phone, insurance_provider, insurance_id, notes, id);
  } else {
    db.prepare('INSERT INTO member_health (member_id,blood_type,allergies,medications,conditions,doctor_name,doctor_phone,insurance_provider,insurance_id,notes) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, blood_type, allergies, medications, conditions, doctor_name, doctor_phone, insurance_provider, insurance_id, notes);
  }
  res.json(db.prepare('SELECT * FROM member_health WHERE member_id=?').get(id));
});

// ── Routes: Shared lists ──────────────────────────────────────────────────────
app.get('/api/lists', requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT l.*,
      (SELECT COUNT(*) FROM shared_list_items WHERE list_id=l.id) AS item_count,
      (SELECT COUNT(*) FROM shared_list_items WHERE list_id=l.id AND checked=0) AS unchecked_count
    FROM shared_lists l ORDER BY l.created_at DESC`).all();
  res.json(rows);
});
app.post('/api/lists', requireAuth, (req, res) => {
  const { name, emoji='📋' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const r = db.prepare('INSERT INTO shared_lists (name,emoji) VALUES (?,?)').run(name.trim(), emoji);
  const row = db.prepare('SELECT * FROM shared_lists WHERE id=?').get(r.lastInsertRowid);
  res.json({ ...row, item_count: 0, unchecked_count: 0 });
});
app.put('/api/lists/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  const l = db.prepare('SELECT * FROM shared_lists WHERE id=?').get(id);
  if (!l) return res.status(404).json({ error: 'Not found' });
  const { name, emoji } = req.body || {};
  db.prepare('UPDATE shared_lists SET name=?,emoji=? WHERE id=?')
    .run(name?.trim()||l.name, emoji||l.emoji, id);
  const row = db.prepare('SELECT * FROM shared_lists WHERE id=?').get(id);
  const item_count = db.prepare('SELECT COUNT(*) as c FROM shared_list_items WHERE list_id=?').get(id)?.c || 0;
  const unchecked_count = db.prepare('SELECT COUNT(*) as c FROM shared_list_items WHERE list_id=? AND checked=0').get(id)?.c || 0;
  res.json({ ...row, item_count, unchecked_count });
});
app.delete('/api/lists/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM shared_list_items WHERE list_id=?').run(id);
  db.prepare('DELETE FROM shared_lists WHERE id=?').run(id);
  res.json({ ok: true });
});
app.get('/api/lists/:id/items', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM shared_list_items WHERE list_id=? ORDER BY checked, created_at').all(Number(req.params.id)));
});
app.post('/api/lists/:id/items', requireAuth, (req, res) => {
  const listId = Number(req.params.id);
  const { name } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const r = db.prepare('INSERT INTO shared_list_items (list_id,name) VALUES (?,?)').run(listId, name.trim());
  res.json(db.prepare('SELECT * FROM shared_list_items WHERE id=?').get(r.lastInsertRowid));
});
app.delete('/api/lists/:id/items/checked', requireAuth, (req, res) => {
  db.prepare('DELETE FROM shared_list_items WHERE list_id=? AND checked=1').run(Number(req.params.id));
  res.json({ ok: true });
});
app.put('/api/lists/:id/items/:iid', requireAuth, (req, res) => {
  const listId = Number(req.params.id);
  const iid = Number(req.params.iid);
  const { checked } = req.body || {};
  const item = db.prepare('SELECT id FROM shared_list_items WHERE id=? AND list_id=?').get(iid, listId);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  db.prepare('UPDATE shared_list_items SET checked=? WHERE id=? AND list_id=?').run(checked?1:0, iid, listId);
  res.json(db.prepare('SELECT * FROM shared_list_items WHERE id=?').get(iid));
});
app.delete('/api/lists/:id/items/:iid', requireAuth, (req, res) => {
  const listId = Number(req.params.id);
  const iid = Number(req.params.iid);
  const item = db.prepare('SELECT id FROM shared_list_items WHERE id=? AND list_id=?').get(iid, listId);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  db.prepare('DELETE FROM shared_list_items WHERE id=? AND list_id=?').run(iid, listId);
  res.json({ ok: true });
});

// ── Routes: Projects ──────────────────────────────────────────────────────────
app.get('/api/projects', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all());
});
app.post('/api/projects', requireAdmin, (req, res) => {
  const { title, description='', status='planned', priority='medium', cost_estimate=0, cost_actual=0, due_date='' } = req.body || {};
  if (!title?.trim()) return res.status(400).json({ error: 'title required' });
  const r = db.prepare('INSERT INTO projects (title,description,status,priority,cost_estimate,cost_actual,due_date) VALUES (?,?,?,?,?,?,?)')
    .run(title.trim(), description, status, priority, Number(cost_estimate)||0, Number(cost_actual)||0, due_date);
  res.json(db.prepare('SELECT * FROM projects WHERE id=?').get(r.lastInsertRowid));
});
app.put('/api/projects/:id', requireAdmin, (req, res) => {
  const p = db.prepare('SELECT * FROM projects WHERE id=?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Not found' });
  const { title, description, status, priority, cost_estimate, cost_actual, due_date } = req.body || {};
  db.prepare('UPDATE projects SET title=?,description=?,status=?,priority=?,cost_estimate=?,cost_actual=?,due_date=? WHERE id=?')
    .run(title?.trim()||p.title, description??p.description, status??p.status, priority??p.priority, cost_estimate!=null?Number(cost_estimate):p.cost_estimate, cost_actual!=null?Number(cost_actual):p.cost_actual, due_date??p.due_date, p.id);
  res.json(db.prepare('SELECT * FROM projects WHERE id=?').get(p.id));
});
app.delete('/api/projects/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM projects WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ── Routes: Pantry ────────────────────────────────────────────────────────────
function _pantryEnrich(row) {
  if (!row) return row;
  const out = { ...row };
  if (row.expires_on) {
    const today = new Date(localDate() + 'T00:00:00');
    const exp = new Date(row.expires_on + 'T00:00:00');
    const days = Math.round((exp - today) / 86400000);
    out.days_until_expiry = days;
    out.expiry_status = days < 0 ? 'expired' : days <= 3 ? 'expiring_soon' : 'ok';
  } else {
    out.days_until_expiry = null;
    out.expiry_status = 'ok';
  }
  return out;
}
app.get('/api/pantry', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM pantry_items ORDER BY location, name').all();
  res.json(rows.map(_pantryEnrich));
});
app.post('/api/pantry', requireAuth, (req, res) => {
  const { name, location='Pantry', quantity=1, unit='', expires_on='', low_stock_at=0, category='Other' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const r = db.prepare('INSERT INTO pantry_items (name,location,quantity,unit,expires_on,low_stock_at,category) VALUES (?,?,?,?,?,?,?)')
    .run(name.trim(), location, Number(quantity)||0, unit, expires_on, Number(low_stock_at)||0, category);
  res.json(_pantryEnrich(db.prepare('SELECT * FROM pantry_items WHERE id=?').get(r.lastInsertRowid)));
});
app.post('/api/pantry/import', requireAuth, (req, res) => {
  const rows = Array.isArray(req.body?.items) ? req.body.items : [];
  const ins = db.prepare('INSERT INTO pantry_items (name,location,quantity,unit,expires_on,low_stock_at,category) VALUES (?,?,?,?,?,?,?)');
  let added = 0, skipped = 0;
  db.transaction(() => {
    for (const row of rows) {
      const name = (row?.name || '').trim();
      if (!name) { skipped++; continue; }
      ins.run(name, row.location || 'Pantry', Number(row.quantity) || 0, row.unit || '', row.expires_on || '', Number(row.low_stock_at) || 0, row.category || 'Other');
      added++;
    }
  })();
  res.json({ added, skipped });
});
app.post('/api/pantry/photo-parse', requireAuth, async (req, res) => {
  const { images, mimeType } = req.body || {};
  if (!Array.isArray(images) || !images.length) return res.status(400).json({ error: 'images array required' });
  const getSetting = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const hasKey = !!(getSetting('ai_api_key') || getSetting('anthropic_api_key') || process.env.ANTHROPIC_API_KEY);
  if (!hasKey) return res.status(400).json({ error: 'no_ai_key' });
  const items = await callAiForPantryPhotos(images, mimeType || 'image/jpeg');
  res.json({ items });
});
app.put('/api/pantry/:id', requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM pantry_items WHERE id=?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Not found' });
  const { name, location, quantity, unit, expires_on, low_stock_at, category } = req.body || {};
  db.prepare('UPDATE pantry_items SET name=?,location=?,quantity=?,unit=?,expires_on=?,low_stock_at=?,category=? WHERE id=?')
    .run(name?.trim()||p.name, location??p.location, quantity!=null?Number(quantity):p.quantity, unit??p.unit, expires_on??p.expires_on, low_stock_at!=null?Number(low_stock_at):p.low_stock_at, category??p.category, p.id);
  res.json(_pantryEnrich(db.prepare('SELECT * FROM pantry_items WHERE id=?').get(p.id)));
});
app.delete('/api/pantry/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM pantry_items WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});
app.put('/api/pantry/:id/use', requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM pantry_items WHERE id=?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Not found' });
  const amount = Number(req.body?.amount ?? 1) || 1;
  const nextQty = Math.max(0, (p.quantity || 0) - amount);
  db.prepare('UPDATE pantry_items SET quantity=? WHERE id=?').run(nextQty, p.id);
  res.json(_pantryEnrich(db.prepare('SELECT * FROM pantry_items WHERE id=?').get(p.id)));
});
app.post('/api/pantry/add-to-grocery', requireAuth, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) return res.json({ added: 0 });
  const items = db.prepare(`SELECT * FROM pantry_items WHERE id IN (${ids.map(()=>'?').join(',')})`).all(...ids);
  const ins = db.prepare("INSERT INTO grocery (name,category,checked) VALUES (?,?,0)");
  let added = 0;
  for (const it of items) {
    ins.run(it.name, it.category || 'Other');
    added++;
  }
  res.json({ added });
});

// ── Routes: Wishlist ──────────────────────────────────────────────────────────
app.get('/api/wishlist', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM wishlist_items ORDER BY created_at DESC').all());
});
app.post('/api/wishlist', requireAuth, (req, res) => {
  const { name, url='', target_price=null, category='Other', notes='' } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: 'name required' });
  const r = db.prepare('INSERT INTO wishlist_items (name,url,target_price,category,notes) VALUES (?,?,?,?,?)')
    .run(decodeXmlEntities(name.trim()), url, target_price!=null && target_price!==''?Number(target_price):null, category, notes);
  res.json(db.prepare('SELECT * FROM wishlist_items WHERE id=?').get(r.lastInsertRowid));
});
app.put('/api/wishlist/:id', requireAuth, (req, res) => {
  const w = db.prepare('SELECT * FROM wishlist_items WHERE id=?').get(Number(req.params.id));
  if (!w) return res.status(404).json({ error: 'Not found' });
  const { name, url, target_price, category, notes } = req.body || {};
  const nextTarget = target_price !== undefined ? (target_price!=null && target_price!==''?Number(target_price):null) : w.target_price;
  db.prepare('UPDATE wishlist_items SET name=?,url=?,target_price=?,category=?,notes=? WHERE id=?')
    .run(decodeXmlEntities((name??w.name).trim()), url??w.url, nextTarget, category??w.category, notes??w.notes, w.id);
  res.json(db.prepare('SELECT * FROM wishlist_items WHERE id=?').get(w.id));
});
app.delete('/api/wishlist/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM wishlist_items WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});
app.post('/api/wishlist/:id/check', requireAuth, async (req, res) => {
  const w = db.prepare('SELECT * FROM wishlist_items WHERE id=?').get(Number(req.params.id));
  if (!w) return res.status(404).json({ error: 'Not found' });
  if (!w.url) return res.status(400).json({ error: 'no_url' });
  const price = await checkWishlistPrice(w.url);
  recordWishlistCheck(w.id, price);
  if (price != null && w.target_price != null && price <= w.target_price) {
    await sendPushToAll({ title: 'Kith', body: `${w.name} dropped to $${price} (target $${w.target_price})`, tag: 'wishlist-price' });
  }
  res.json({ ...db.prepare('SELECT * FROM wishlist_items WHERE id=?').get(w.id), check_failed: price == null });
});

// ── Routes: Claude Inbox ──────────────────────────────────────────────────────
app.get('/api/claude-inbox', requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM claude_inbox ORDER BY created_at ASC').all());
});
app.post('/api/claude-inbox', requireAdmin, (req, res) => {
  const { body } = req.body || {};
  if (!body?.trim()) return res.status(400).json({ error: 'body required' });
  const r = db.prepare("INSERT INTO claude_inbox (sender,body) VALUES ('mike',?)").run(body.trim());
  res.json(db.prepare('SELECT * FROM claude_inbox WHERE id=?').get(r.lastInsertRowid));
});
app.post('/api/claude-inbox/reply', requireAdmin, async (req, res) => {
  const { body } = req.body || {};
  if (!body?.trim()) return res.status(400).json({ error: 'body required' });
  const r = db.prepare("INSERT INTO claude_inbox (sender,body,read) VALUES ('claude',?,1)").run(body.trim());
  await notifyHaMobile(body.trim(), 'Claude replied');
  res.json(db.prepare('SELECT * FROM claude_inbox WHERE id=?').get(r.lastInsertRowid));
});
app.put('/api/claude-inbox/mark-all-read', requireAdmin, (req, res) => {
  db.prepare("UPDATE claude_inbox SET read=1 WHERE sender='mike' AND read=0").run();
  res.json({ ok: true });
});
app.put('/api/claude-inbox/:id/read', requireAdmin, (req, res) => {
  const info = db.prepare('UPDATE claude_inbox SET read=1 WHERE id=?').run(Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});
app.delete('/api/claude-inbox/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM claude_inbox WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ── Routes: Voice Profiles ──────────────────────────────────────────────────────
app.get('/api/voice-profiles', requireAdmin, (req, res) => {
  res.json(db.prepare(`
    SELECT vp.*, fm.name as member_name, fm.color as member_color, fm.initials as member_initials
    FROM voice_profiles vp JOIN family_members fm ON fm.id = vp.member_id
    ORDER BY vp.enrolled_at DESC
  `).all());
});
app.post('/api/voice-profiles', requireAdmin, (req, res) => {
  const { member_id, embedding_ref } = req.body || {};
  if (!member_id || !embedding_ref?.trim()) return res.status(400).json({ error: 'member_id and embedding_ref required' });
  const member = db.prepare('SELECT id FROM family_members WHERE id=?').get(Number(member_id));
  if (!member) return res.status(404).json({ error: 'family member not found' });
  const r = db.prepare('INSERT INTO voice_profiles (member_id,embedding_ref) VALUES (?,?)').run(Number(member_id), embedding_ref.trim());
  res.json(db.prepare('SELECT * FROM voice_profiles WHERE id=?').get(r.lastInsertRowid));
});
app.delete('/api/voice-profiles/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM voice_profiles WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ── Routes: School ────────────────────────────────────────────────────────────
app.get('/api/school', requireAuth, (req, res) => {
  const members = db.prepare('SELECT * FROM school_members ORDER BY id').all();
  const classes = db.prepare('SELECT * FROM school_classes ORDER BY school_member_id, period, subject').all();
  res.json(members.map(m => ({ ...m, classes: classes.filter(c => c.school_member_id === m.id) })));
});
app.post('/api/school', requireAdmin, (req, res) => {
  const { member_id=null, school_name='', grade='', teacher_name='', teacher_email='', school_phone='', start_time='', end_time='', notes='' } = req.body || {};
  const r = db.prepare('INSERT INTO school_members (member_id,school_name,grade,teacher_name,teacher_email,school_phone,start_time,end_time,notes) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(member_id||null, school_name, grade, teacher_name, teacher_email, school_phone, start_time, end_time, notes);
  const row = db.prepare('SELECT * FROM school_members WHERE id=?').get(r.lastInsertRowid);
  res.json({ ...row, classes: [] });
});
app.put('/api/school/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const s = db.prepare('SELECT * FROM school_members WHERE id=?').get(id);
  if (!s) return res.status(404).json({ error: 'Not found' });
  const { member_id, school_name, grade, teacher_name, teacher_email, school_phone, start_time, end_time, notes } = req.body || {};
  db.prepare('UPDATE school_members SET member_id=?,school_name=?,grade=?,teacher_name=?,teacher_email=?,school_phone=?,start_time=?,end_time=?,notes=? WHERE id=?')
    .run(member_id!=null?(member_id||null):s.member_id, school_name??s.school_name, grade??s.grade, teacher_name??s.teacher_name, teacher_email??s.teacher_email, school_phone??s.school_phone, start_time??s.start_time, end_time??s.end_time, notes??s.notes, id);
  const row = db.prepare('SELECT * FROM school_members WHERE id=?').get(id);
  const classes = db.prepare('SELECT * FROM school_classes WHERE school_member_id=? ORDER BY period, subject').all(id);
  res.json({ ...row, classes });
});
app.delete('/api/school/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM school_classes WHERE school_member_id=?').run(id);
  db.prepare('DELETE FROM school_members WHERE id=?').run(id);
  res.json({ ok: true });
});
app.post('/api/school/:id/classes', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { period='', subject, teacher='', room='', days='Mon,Tue,Wed,Thu,Fri' } = req.body || {};
  if (!subject?.trim()) return res.status(400).json({ error: 'subject required' });
  const r = db.prepare('INSERT INTO school_classes (school_member_id,period,subject,teacher,room,days) VALUES (?,?,?,?,?,?)')
    .run(id, period, subject.trim(), teacher, room, days);
  res.json(db.prepare('SELECT * FROM school_classes WHERE id=?').get(r.lastInsertRowid));
});
app.put('/api/school/:id/classes/:cid', requireAdmin, (req, res) => {
  const cid = Number(req.params.cid);
  const c = db.prepare('SELECT * FROM school_classes WHERE id=?').get(cid);
  if (!c) return res.status(404).json({ error: 'Not found' });
  const { period, subject, teacher, room, days } = req.body || {};
  db.prepare('UPDATE school_classes SET period=?,subject=?,teacher=?,room=?,days=? WHERE id=?')
    .run(period??c.period, subject?.trim()||c.subject, teacher??c.teacher, room??c.room, days??c.days, cid);
  res.json(db.prepare('SELECT * FROM school_classes WHERE id=?').get(cid));
});
app.delete('/api/school/:id/classes/:cid', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM school_classes WHERE id=?').run(Number(req.params.cid));
  res.json({ ok: true });
});

// ── HA WebSocket — real-time entity state changes ────────────────────────────
let _haWs = null, _haWsRetryMs = 2000, _haWsTimer = null;

function _haWsCfg() {
  const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  return { url: g('ha_url').replace(/\/$/, ''), token: g('ha_token') };
}
// Cached tracked entity set — refreshed every 60s to avoid DB reads on every HA event
let _haWsTrackedCache = null, _haWsTrackedAt = 0;
function _haWsTracked() {
  if (_haWsTrackedCache && Date.now() - _haWsTrackedAt < 60000) return _haWsTrackedCache;
  const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  _haWsTrackedCache = new Set([
    ...g('ha_person_entities').split(','),
    ...g('ha_sensor_entities').split(','),
    g('ha_climate_entity'),
    g('ha_media_entity'),
  ].map(s => s.trim()).filter(Boolean));
  _haWsTrackedAt = Date.now();
  return _haWsTrackedCache;
}
function haWsConnect() {
  const { url, token } = _haWsCfg();
  if (!url || !token) return;
  const wsUrl = url.replace(/^https/, 'wss').replace(/^http/, 'ws') + '/api/websocket';
  try { _haWs = new WebSocket(wsUrl, { rejectUnauthorized: false }); }
  catch (e) { console.warn('[ha-ws] connect error:', e.message); return haWsScheduleReconnect(); }
  let msgId = 1;
  _haWs.on('open', () => { console.log('[ha-ws] connected'); _haWsRetryMs = 2000; });
  _haWs.on('message', raw => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'auth_required') {
      _haWs.send(JSON.stringify({ type: 'auth', access_token: token }));
    } else if (msg.type === 'auth_ok') {
      _haWs.send(JSON.stringify({ id: msgId++, type: 'subscribe_events', event_type: 'state_changed' }));
      console.log('[ha-ws] authenticated + subscribed to state_changed');
    } else if (msg.type === 'auth_invalid') {
      console.error('[ha-ws] auth invalid — check HA token'); _haWsRetryMs = 60000; _haWs.close();
    } else if (msg.type === 'event') {
      const { entity_id, new_state, old_state } = msg.event?.data || {};
      if (!entity_id) return;
      // Media players: react to any music-playing media_player entity (any
      // Sonos zone can start/stop), bypassing the generic tracked-entity
      // whitelist and the state-equality guard — track changes on a
      // playing zone surface as attribute-only updates. Scoped to
      // media_content_type 'music' so a TV/soundbar playing a movie doesn't
      // get picked up as "now playing" music.
      if (entity_id.startsWith('media_player.')) {
        if (new_state?.state === 'playing' && new_state?.attributes?.media_content_type === 'music') {
          const attrs = new_state.attributes || {};
          const ep = attrs.entity_picture || '';
          _lastfmCache = { playing: true, title: attrs.media_title || '', artist: attrs.media_artist || '', thumb: ep.startsWith('http') ? ep : '' };
          _lastfmCacheAt = Date.now();
        } else {
          // Not playing music (stopped, paused, or playing something that
          // isn't music) — can't tell from a single event whether another
          // zone is still playing, so invalidate and let the next poll
          // re-scan all zones via REST.
          _lastfmCacheAt = 0;
        }
        return;
      }
      if (!_haWsTracked().has(entity_id)) return;
      const _g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
      // Skip attribute-only changes for all other entities
      if (new_state?.state === old_state?.state) return;
      const _personIds = new Set(_g('ha_person_entities').split(',').map(s => s.trim()).filter(Boolean));
      const _climateId = _g('ha_climate_entity').trim();
      if (_personIds.has(entity_id)) {
        _wInvalidate('who_home');
      } else if (entity_id === _climateId || entity_id.startsWith('climate.')) _wInvalidate('thermostat');
      else _wInvalidate('ha_sensors');
      broadcastSSE('refresh', { source: 'ha', entity: entity_id });
    }
  });
  _haWs.on('close', () => { console.log('[ha-ws] disconnected'); haWsScheduleReconnect(); });
  _haWs.on('error', e => console.warn('[ha-ws] error:', e.message));
}
function haWsScheduleReconnect() {
  if (_haWsTimer) return;
  _haWsTimer = setTimeout(() => { _haWsTimer = null; haWsConnect(); }, _haWsRetryMs);
  _haWsRetryMs = Math.min(_haWsRetryMs * 2, 30000);
}
function haWsRestart() {
  if (_haWsTimer) { clearTimeout(_haWsTimer); _haWsTimer = null; }
  if (_haWs) { _haWs.removeAllListeners(); try { _haWs.close(); } catch {} _haWs = null; }
  _haWsRetryMs = 2000;
  _haWsTrackedCache = null; // force entity list refresh on next event
  haWsConnect();
}
setTimeout(haWsConnect, 3000); // wait for DB init

// ── Homey background poller — real-time timeline + presence ───────────────────
let _homeyTlKey = null;   // newest timeline entry key (to detect new ones)
let _homeyPresence = {};  // userId → present boolean
let _homeyNames = {};    // userId → display name

async function homeyPoll() {
  const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const homeyUrl = g('homey_url').replace(/\/$/, '');
  const homeyToken = g('homey_token');
  if (!homeyUrl || !homeyToken) return;
  const hdrs = { Authorization: `Bearer ${homeyToken}` };
  const unwrap = r => (r && typeof r === 'object' && 'result' in r) ? r.result : r;

  // Timeline — detect new flow notification entries
  try {
    const tlRaw = await fetch(`${homeyUrl}/api/manager/notifications/notification/`, {
      headers: hdrs, signal: AbortSignal.timeout(8000),
    }).then(r => r.json()).catch(e => { console.warn('[homey-poll] timeline fetch error:', e?.message); return null; });
    const tlData = unwrap(tlRaw);
    if (tlData && typeof tlData === 'object') {
      // Find newest entry by dateCreated (handles both UUIDs and numeric keys)
      const entries = Object.entries(tlData).map(([key, val]) => ({ _key: key, ...val }));
      if (entries.length) {
        // dateCreated is a unix number on old firmware, an ISO string on current Homey notifications
        const ts = e => { const n = Number(e.dateCreated); return isNaN(n) ? (Date.parse(e.dateCreated) || 0) : n; };
        entries.sort((a, b) => ts(b) - ts(a));
        const newest = entries[0];
        const newestKey = newest._key;
        if (_homeyTlKey !== null && newestKey !== _homeyTlKey) {
          let created_at = new Date().toISOString();
          if (newest.dateCreated) {
            const num = Number(newest.dateCreated);
            if (!isNaN(num)) created_at = new Date(num < 1e10 ? num * 1000 : num).toISOString();
            else if (Date.parse(newest.dateCreated)) created_at = new Date(newest.dateCreated).toISOString();
          }
          broadcastSSE('activity', {
            title: newest.title || newest.excerpt || 'Homey',
            message: newest.excerpt || '',
            icon: '🏡', source: 'homey', created_at,
          });
        }
        _homeyTlKey = newestKey;
      }
    } else {
      console.warn('[homey-poll] timeline: unexpected response shape:', JSON.stringify(tlRaw)?.slice(0, 200));
    }
  } catch (e) { console.warn('[homey-poll] timeline error:', e?.message); }

  // Presence — detect changes for mapped Homey users
  const personStr = g('homey_person_devices');
  if (!personStr) { console.warn('[homey-poll] homey_person_devices not set — skipping presence'); return; }
  try {
    const uids = personStr.split(',').map(s => s.trim()).filter(Boolean);
    const urRaw = await fetch(`${homeyUrl}/api/manager/users/user/`, {
      headers: hdrs, signal: AbortSignal.timeout(8000),
    }).then(r => r.json()).catch(e => { console.warn('[homey-poll] users fetch error:', e?.message); return null; });
    const usersData = unwrap(urRaw);
    if (!usersData || typeof usersData !== 'object') {
      console.warn('[homey-poll] users: unexpected response:', JSON.stringify(urRaw)?.slice(0, 200));
      return;
    }
    const usersMap = Array.isArray(usersData)
      ? Object.fromEntries(usersData.map(u => [u.id, u]))
      : usersData;
    const availableUids = Object.keys(usersMap);
    const firstRun = Object.keys(_homeyPresence).length === 0;
    if (firstRun) console.log('[homey-poll] first run — seeding presence, available UIDs:', availableUids);
    let changed = false;
    for (const uid of uids) {
      const u = usersMap[uid];
      if (!u) {
        console.warn(`[homey-poll] configured UID "${uid}" not found in Homey users. Available: ${availableUids.join(', ')}`);
        continue;
      }
      const name = (u.name || uid).split(' ')[0];
      _homeyNames[uid] = name;
      if (_homeyPresence[uid] !== u.present) {
        const wasPresent = _homeyPresence[uid];
        _homeyPresence[uid] = u.present;
        changed = true;
        console.log(`[homey-poll] presence change: ${name} (${uid}) ${wasPresent} → ${u.present} firstRun=${firstRun}`);
      }
    }
    if (changed) {
      _wInvalidate('who_home');
      broadcastSSE('refresh', { source: 'homey', widgets: ['who_home'] });
    }
  } catch (e) { console.warn('[homey-poll] presence error:', e?.message); }
}

setInterval(() => homeyPoll().catch(() => {}), 15000);
setTimeout(() => homeyPoll().catch(() => {}), 6000); // initial run after 6s

// ── Homey real-time socket.io connection ──────────────────────────────────────
let _homeySocket = null;
let _homeyDeviceBroadcastTimer = null; // throttle device capability SSE bursts

function homeySocketConnect() {
  const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
  const url = g('homey_url').replace(/\/$/, '');
  const token = g('homey_token');
  if (!url || !token) return;

  if (_homeySocket) { try { _homeySocket.disconnect(); } catch {} _homeySocket = null; }
  if (_homeyDeviceBroadcastTimer) { clearTimeout(_homeyDeviceBroadcastTimer); _homeyDeviceBroadcastTimer = null; }

  console.log('[homey-socket] connecting to', url);
  _homeySocket = socketIoClient(url, {
    transports: ['websocket'],
    auth: { token },
    reconnection: true,
    reconnectionDelay: 5000,
    reconnectionAttempts: Infinity,
    timeout: 10000,
  });

  _homeySocket.on('connect', () => console.log('[homey-socket] connected, id:', _homeySocket.id));
  _homeySocket.on('disconnect', reason => console.log('[homey-socket] disconnected:', reason));
  _homeySocket.on('connect_error', err => console.warn('[homey-socket] connect error:', err.message));

  _homeySocket.on('realtime', (type, id, data) => {
    const t = String(type || '').toLowerCase();
    const isUserEvent = t.includes('user') || t === 'presence';
    const isPresentEvent = t.includes('present') || id === 'present' || typeof data === 'boolean' || data?.present !== undefined;
    if (isUserEvent) {
      console.log('[homey-socket] realtime (user):', type, id, JSON.stringify(data)?.slice(0, 120));
    }

    // Presence: user present state changed
    // Homey may send: (type='user.UID.present', id='present'), (type='user', id='present', data={value:bool}),
    // (type='user.UID', id='present'), or even (type='presence', id=UID).
    if (isUserEvent && isPresentEvent) {
      const parts = t.split('.');
      let userId = null;
      if (id === 'present') {
        // UID is embedded in the type string
        const uIdx = parts.findIndex(p => p === 'user');
        const candidate = uIdx >= 0 ? parts[uIdx + 1] : null;
        userId = (candidate && candidate !== 'present') ? candidate : null;
        // Fallback: if type is just 'user', no UID in type — try data.id or data.userId
        if (!userId) userId = data?.id || data?.userId || null;
      } else {
        // id is the UID (or a fallback structure)
        userId = id && id !== 'present' ? id : null;
      }
      const _configuredUids = g('homey_person_devices').split(',').map(s => s.trim()).filter(Boolean);
      console.log(`[homey-socket] presence — extracted userId=${userId} configuredUids=${JSON.stringify(_configuredUids)}`);
      if (!userId || !_configuredUids.includes(userId)) {
        console.log(`[homey-socket] presence — SKIPPED (userId not in configured list)`);
        return;
      }
      console.log('[homey-socket] presence event — refreshing who_home', userId, data);
      const nowPresent = data === true || data?.value === true || data?.present === true;
      const wasPresent = _homeyPresence[userId];
      _homeyPresence[userId] = nowPresent;
      _wInvalidate('who_home');
      broadcastSSE('refresh', { source: 'homey', widgets: ['who_home'] });
      return;
    }

    // Device capability change — throttle to at most one SSE broadcast per 10s
    if (t.includes('device') || t.includes('capability')) {
      _wInvalidate('ha_sensors');
      _wInvalidate('thermostat');
      if (!_homeyDeviceBroadcastTimer) {
        _homeyDeviceBroadcastTimer = setTimeout(() => {
          _homeyDeviceBroadcastTimer = null;
          broadcastSSE('refresh', { source: 'homey', widgets: ['ha_sensors', 'thermostat'] });
        }, 10000);
      }
    }
  });

  // Catch-all: log unknown events (throttled per-event-name to avoid spam)
  const _anyLogSeen = {};
  _homeySocket.onAny((event, ...args) => {
    if (event === 'realtime' || event === 'connect' || event === 'disconnect') return;
    const key = String(event).slice(0, 40);
    const cnt = (_anyLogSeen[key] || 0) + 1;
    _anyLogSeen[key] = cnt;
    if (cnt <= 3) console.log('[homey-socket] unknown event:', event, JSON.stringify(args)?.slice(0, 200));
  });
}

setTimeout(homeySocketConnect, 8000); // after DB + poll init

// Sync US federal holidays into the events table (runs on boot + yearly cron)
async function syncUSHolidays() {
  const exists = db.prepare('SELECT id FROM events WHERE external_id=?');
  const ins = db.prepare('INSERT INTO events (title,date,time,calendar,color,source,external_id) VALUES (?,?,?,?,?,?,?)');
  for (const year of [new Date().getFullYear(), new Date().getFullYear() + 1]) {
    try {
      const r = await fetch(`https://date.nager.at/api/v3/PublicHolidays/${year}/US`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const holidays = await r.json();
      for (const h of holidays) {
        if (!h.global || !h.types?.includes('Public')) continue;
        const extId = `nager-${h.date}`;
        if (!exists.get(extId)) ins.run(h.localName || h.name, h.date, 'All day', 'kith', '#FF6B6B', 'holiday', extId);
      }
    } catch (e) { console.error('[holidays]', e?.message || e); }
  }
}
syncUSHolidays();
cron.schedule('0 3 1 1 *', syncUSHolidays, { timezone: getTimezone() }); // re-sync on Jan 1st each year

// ── Cleanup: expired messages + old delivered packages ────────────────────────
cron.schedule('0 * * * *', () => {
  try {
    db.prepare("DELETE FROM messages WHERE expires_at <= datetime('now')").run();
    reconcileDeliveredPackages();
    reconcileBillPayments();
    db.prepare("DELETE FROM packages WHERE delivered=1 AND created_at < datetime('now', '-3 days')").run();
  } catch (e) { console.error('[cleanup]', e?.message || e); }
}, { timezone: getTimezone() });

// ── IMAP email polling ────────────────────────────────────────────────────────
const g = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
// One-time migration: UID history was previously stored under a bare
// 'INBOX' key. Renaming it to the new account-scoped key (below) up front
// means the currently-configured account's own already-processed mail
// isn't mistaken for unseen on the next boot — without this, scanImap30Days
// running at startup would reprocess up to 30 days of already-handled mail
// through the AI classifier. No-ops on every boot after the first, since by
// then no rows are left under the bare 'INBOX' key to rename.
try {
  const curImapUser = g('imap_user');
  if (curImapUser) db.prepare("UPDATE imap_processed_uids SET mailbox=? WHERE mailbox='INBOX'").run(`${curImapUser}:INBOX`);
} catch {}
// UID tracking — persisted in DB so server restarts don't reprocess emails.
// IMAP UIDs are only unique within a single account's mailbox — if the
// connected account is ever switched, the new account's UIDs could
// collide with the old account's history and get silently skipped. Folding
// the account into the `mailbox` key (rather than a bare 'INBOX') scopes
// dedup per-account for free, using the table's existing (uid,mailbox)
// primary key — no schema migration needed. Old rows under a previous
// account's key are simply orphaned and age out via the 60-day prune below.
const _uidSeen = (uid, mailbox = 'INBOX') =>
  !!db.prepare('SELECT 1 FROM imap_processed_uids WHERE uid=? AND mailbox=?').get(uid, mailbox);
const _uidMark = (uid, mailbox = 'INBOX') => {
  try { db.prepare('INSERT OR IGNORE INTO imap_processed_uids (uid,mailbox) VALUES (?,?)').run(uid, mailbox); } catch {}
};
function stripHtml(html) { return html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<style[^>]*>[\s\S]*?<\/style>/gi,'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim(); }

// Carrier detection from tracking-number format — same technique aggregator apps
// (Shop, PayPal's own tracker, 17Track) use to fill in a carrier the email text
// itself never names (common with marketplace/3rd-party-seller shipping emails).
// Only ever fills a gap; never overrides a carrier the AI already read from the email.
// Deliberately excludes FedEx/DHL: their tracking numbers are plain digit strings
// with no distinguishing prefix, so length-only matching risks mislabeling a number
// that isn't even a real tracking number — a wrong carrier is worse than a blank one.
const TRACKING_CARRIER_PATTERNS = [
  { carrier: 'UPS',    re: /^1Z[0-9A-Z]{16}$/i },
  { carrier: 'Amazon', re: /^TBA\d{12}$/i },
  { carrier: 'USPS',   re: /^(94|93|92|95)\d{20}$/ },
  { carrier: 'USPS',   re: /^[A-Z]{2}\d{9}US$/i },
  { carrier: 'OnTrac', re: /^[CD]\d{14}$/i },
];
function detectCarrierFromTracking(trackingNumber) {
  if (!trackingNumber) return '';
  const t = trackingNumber.trim().replace(/[\s-]/g, '');
  const match = TRACKING_CARRIER_PATTERNS.find(p => p.re.test(t));
  return match ? match.carrier : '';
}

// Dedup helpers — called from webhook, pollImap, and scanImap30Days
function upsertPackage(pkg, subject) {
  const carrier = (pkg.carrier && pkg.carrier !== 'other') ? pkg.carrier : (detectCarrierFromTracking(pkg.tracking_number) || pkg.carrier || '');
  // Amazon comes from Home Assistant while it is reporting it; its emails are skipped.
  if (haCarrierLive(carrier)) return false;
  if (pkg.tracking_number) {
    const byTracking = db.prepare('SELECT * FROM packages WHERE tracking_number=? ORDER BY id DESC').get(pkg.tracking_number);
    if (byTracking) {
      // Later emails for the same package (new date, out for delivery, delay) update the row.
      const ch = byTracking.delivered ? null : emailUpdate(byTracking, pkg, subject);
      if (ch) {
        db.prepare(`UPDATE packages SET ${Object.keys(ch).map(k => `${k}=?`).join(',')} WHERE id=?`).run(...Object.values(ch), byTracking.id);
        broadcastSSE('packages', { action: 'reload' });
      }
      return false;
    }
    // Upgrade a subject-only entry to include the tracking number
    const bySubject = db.prepare(`SELECT id FROM packages WHERE source_subject=? AND (tracking_number IS NULL OR tracking_number='')`).get(subject);
    if (bySubject) {
      db.prepare('UPDATE packages SET tracking_number=?,carrier=?,expected_date=? WHERE id=?')
        .run(pkg.tracking_number, carrier, pkg.expected_date || '', bySubject.id);
      broadcastSSE('packages', { action: 'reload' });
      return false; // updated, not inserted
    }
  } else {
    if (db.prepare('SELECT id FROM packages WHERE source_subject=?').get(subject)) return false;
    // "Out for delivery 1 item: X" after "Shipped 1 item: X" is the same package, not a new one
    if (undeliveredMatching(subject).length) return false;
  }
  db.prepare('INSERT INTO packages (carrier,tracking_number,description,expected_date,source_subject) VALUES (?,?,?,?,?)')
    .run(carrier, pkg.tracking_number || '', pkg.description || subject, pkg.expected_date || '', subject);
  broadcastSSE('packages', { action: 'reload' });
  return true;
}

function normBillName(name) {
  return name.toLowerCase().replace(/\.(com|net|org|io|co)$/i, '').replace(/\s+/g, ' ').trim();
}
function billExists(payee, recurrence) {
  const norm = normBillName(payee);
  return db.prepare(`SELECT id FROM bills WHERE recurrence=? AND active=1
    AND (lower(name)=lower(?) OR lower(replace(replace(replace(replace(replace(name,'.com',''),'.net',''),'.org',''),'.io',''),'.co',''))=?)`
  ).get(recurrence || 'monthly', payee, norm);
}
function insertBill(bill) {
  if (!bill?.is_bill || !bill.payee) return false;
  if (billExists(bill.payee, bill.recurrence)) return false;
  const dueDay = bill.due_date ? (parseInt(bill.due_date.split('-')[2]) || 1) : 1;
  db.prepare('INSERT INTO bills (name,amount,due_day,due_date,recurrence) VALUES (?,?,?,?,?)')
    .run(bill.payee, Number(bill.amount) || 0, dueDay, bill.due_date || '', bill.recurrence || 'monthly');
  broadcastSSE('bills', { action: 'reload' });
  return true;
}

// ── Home Assistant parcels ───────────────────────────────────────────────────
// Mike 2026-11-22: Amazon packages come from HA's Amazon parcel integration, not from reading
// emails. Every parcel sensor HA has is one row, keyed by tracking number. USPS moved back to
// email 2026-11-25 (the HA USPS integration kept losing its login); FedEx/UPS and the rest too.
const HA_CARRIERS = ['Amazon'];
const haCarrierSeen = {}; // carrier -> ms of the last sync where its HA summary sensor was working
function haCarrierLive(carrier) {
  const c = HA_CARRIERS.find(x => x.toLowerCase() === String(carrier || '').toLowerCase());
  return !!c && Date.now() - (haCarrierSeen[c] || 0) < 2 * 3600 * 1000;
}

const haMissingSince = {}; // package id -> ms when HA first stopped listing it
const HA_MISSING_MS = Number(process.env.HA_MISSING_MS || 3600 * 1000);
function amazonOrderId(tracking, url) {
  const m = /^(\d{3}-\d{7}-\d{7})/.exec(tracking || '') || /[?&]orderId=(\d{3}-\d{7}-\d{7})/.exec(url || '');
  return m ? m[1] : '';
}
// True when every item named in an older row's description is one of this parcel's items.
// Item names can contain commas, so strip the known names instead of splitting.
function itemsCovered(description, items) {
  if (!items.length) return false;
  let rest = String(description || '');
  for (const it of [...items].sort((x, y) => y.length - x.length)) rest = rest.split(it).join('');
  return rest.replace(/[\s,]/g, '') === '';
}

async function syncHaParcels() {
  const haUrl = (gs('ha_url') || '').replace(/\/$/, ''); const haToken = gs('ha_token') || '';
  if (!haUrl || !haToken) return;
  const r = await fetch(`${haUrl}/api/states`, { headers: { Authorization: `Bearer ${haToken}` }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`HA states HTTP ${r.status}`);
  const states = await r.json();
  for (const s of states) {
    // Summary sensor per integration, e.g. sensor.amazon_..._incoming_parcels ("Data provided by Amazon")
    if (!s.entity_id.startsWith('sensor.') || !s.entity_id.endsWith('_incoming_parcels') || isNaN(Number(s.state))) continue;
    const c = HA_CARRIERS.find(x => String(s.attributes?.attribution || '').includes(x));
    if (c) haCarrierSeen[c] = Date.now();
  }
  const parcels = states.filter(s => s.entity_id.startsWith('sensor.') && s.attributes?.barcode && s.attributes?.raw
    && HA_CARRIERS.includes(s.attributes.carrier));
  // Amazon's count of incoming parcels; vanished rows are only closed when HA's list is complete.
  const summaryCount = {};
  for (const s of states) if (s.entity_id.endsWith('_incoming_parcels')) {
    const c = HA_CARRIERS.find(x => String(s.attributes?.attribution || '').includes(x));
    if (c && !isNaN(Number(s.state))) summaryCount[c] = (summaryCount[c] || 0) + Number(s.state);
  }
  const find = db.prepare('SELECT id, delivered FROM packages WHERE tracking_number=? ORDER BY id DESC');
  const upd = db.prepare("UPDATE packages SET carrier=?, description=?, expected_date=?, status=?, delivered=?, source='ha', track_url=?, photo_entity=? WHERE id=?");
  const ins = db.prepare("INSERT INTO packages (carrier,tracking_number,description,expected_date,status,delivered,source_subject,source,track_url,photo_entity) VALUES (?,?,?,?,?,0,'','ha',?,?)");
  const openHa = db.prepare("SELECT id, delivered, carrier, tracking_number, description, track_url FROM packages WHERE delivered=0 AND source='ha' ORDER BY id DESC");
  const setBarcode = db.prepare('UPDATE packages SET tracking_number=? WHERE id=?');
  const closeAs = db.prepare('UPDATE packages SET delivered=1, status=? WHERE id=? AND delivered=0');
  let changed = 0;
  db.transaction(() => {
    for (const s of parcels) {
      const a = s.attributes, raw = a.raw || {};
      const items = Array.isArray(raw.items) ? raw.items.filter(Boolean) : [];
      const desc = items.length ? items.join(', ') : (raw.shipperName || `${a.carrier} package`);
      const delivered = a.delivered ? 1 : 0;
      const date = String((delivered && a.delivered_at) || a.planned_from || raw.deliveryInfo?.deliveryDate || '').slice(0, 10);
      const status = delivered ? 'Delivered' : (a.raw_status || a.status || '');
      const photo = raw.delivery_photo_entity_id || '';
      // Amazon renames a parcel as it moves (order-item number, then shipment id, then TBA
      // number), so the same order + items is one package however its barcode reads now.
      const order = raw.order_id || amazonOrderId(a.barcode, a.url);
      const same = order ? openHa.all().filter(r => r.tracking_number !== a.barcode
        && amazonOrderId(r.tracking_number, r.track_url) === order && itemsCovered(r.description, items)) : [];
      let row = find.get(a.barcode);
      if (!row && same.length) { row = same.shift(); setBarcode.run(a.barcode, row.id); }
      for (const d of same) changed += closeAs.run('Duplicate', d.id).changes;
      if (row) changed += upd.run(a.carrier, desc, date, status, delivered || row.delivered, a.url || '', photo, row.id).changes;
      else if (!delivered) { ins.run(a.carrier, a.barcode, desc, date, status, a.url || '', photo); changed++; }
    }
    // Parcels HA stopped listing were delivered or cancelled; close them after an hour gone.
    const listed = new Set(parcels.map(s => s.attributes.barcode));
    for (const r of openHa.all()) {
      if (listed.has(r.tracking_number)) { delete haMissingSince[r.id]; continue; }
      const c = HA_CARRIERS.find(x => x.toLowerCase() === String(r.carrier).toLowerCase());
      const complete = c && haCarrierLive(c) && summaryCount[c] === parcels.filter(s => s.attributes.carrier === c).length;
      if (!complete) continue;
      haMissingSince[r.id] ??= Date.now();
      if (Date.now() - haMissingSince[r.id] >= HA_MISSING_MS) { changed += closeAs.run('Assumed delivered', r.id).changes; delete haMissingSince[r.id]; }
    }
    // Email rows for carriers HA now reports would show twice; close them.
    for (const c of HA_CARRIERS) if (haCarrierLive(c))
      changed += db.prepare("UPDATE packages SET delivered=1, status='Duplicate' WHERE delivered=0 AND source='email' AND lower(carrier)=lower(?)").run(c).changes;
  })();
  if (changed) broadcastSSE('packages', { action: 'reload' });
}
function runHaParcelSync() { syncHaParcels().catch(e => console.error('[packages] HA sync failed:', e.message)); }

// `before` (optional, 'YYYY-MM-DD HH:MM:SS'): only packages added by then, so an old
// delivery email can't close a newer order of the same item.
function undeliveredMatching(subject, before) {
  return db.prepare('SELECT id, source_subject, created_at FROM packages WHERE delivered=0').all()
    .filter(r => (!before || r.created_at <= before) && samePackage(subject, r.source_subject)).map(r => r.id);
}

function autoDeliverPackage(pkg, subject) {
  let ids = [];
  if (pkg?.tracking_number) { const r = db.prepare('SELECT id FROM packages WHERE tracking_number=? AND delivered=0').get(pkg.tracking_number); if (r) ids = [r.id]; }
  if (!ids.length) { const r = db.prepare('SELECT id FROM packages WHERE source_subject=? AND delivered=0').get(subject); if (r) ids = [r.id]; }
  if (!ids.length) ids = undeliveredMatching(subject);
  if (!ids.length) return false;
  const mark = db.prepare("UPDATE packages SET delivered=1, status='Delivered' WHERE id=?");
  db.transaction(() => ids.forEach(id => mark.run(id)))();
  broadcastSSE('packages', { action: 'reload' });
  return true;
}

// Repairs open packages; idempotent, runs at startup and daily.
//  1. Rows that are themselves delivery notices (saved before those subjects were
//     recognised) close, with their matching shipped rows.
//  2. Delivery emails Kith logged as unmatched are retried against open packages.
//  3. Packages that went quiet close as "Assumed delivered": 7 days past the expected
//     date, or 14 days old with no date. Many carriers never send a delivered email.
function reconcileDeliveredPackages() {
  const mark = db.prepare("UPDATE packages SET delivered=1, status=? WHERE id=? AND delivered=0");
  let n = 0, assumed = 0;
  const close = (ids, status = 'Delivered') => db.transaction(() => ids.forEach(id => { const c = mark.run(status, id).changes; n += c; if (status === 'Assumed delivered') assumed += c; }))();
  for (const r of db.prepare('SELECT id, source_subject FROM packages WHERE delivered=0').all())
    if (DELIVERED_RE.test(r.source_subject || '')) close([r.id, ...undeliveredMatching(r.source_subject)]);
  for (const u of db.prepare("SELECT subject, created_at FROM unmatched_confirmations WHERE type='delivery'").all())
    close(undeliveredMatching(u.subject, u.created_at));
  // Duplicates saved before matching existed ("Shipped" + "Delay in shipping" for one
  // order): keep the newest row, close the older copies.
  const openRows = db.prepare('SELECT id, source_subject FROM packages WHERE delivered=0 ORDER BY created_at DESC, id DESC').all();
  const kept = [];
  for (const r of openRows) {
    if (kept.some(k => samePackage(k.source_subject, r.source_subject))) close([r.id], 'Duplicate');
    else kept.push(r);
  }
  const today = localDate();
  for (const r of db.prepare('SELECT id, expected_date, created_at FROM packages WHERE delivered=0').all()) {
    const stale = r.expected_date
      ? (Date.parse(today) - Date.parse(r.expected_date)) / 86400000 > 7
      : Date.now() - Date.parse(String(r.created_at).replace(' ', 'T') + 'Z') > 14 * 86400000;
    if (stale) close([r.id], 'Assumed delivered');
  }
  if (n) { console.log(`[packages] reconciled ${n} package(s), ${assumed} assumed delivered after going quiet`); broadcastSSE('packages', { action: 'reload' }); }
}

function autoPayBill(bill, when = new Date(), by = '') {
  if (!bill?.payee) return false;
  const existing = billExists(bill.payee, bill.recurrence);
  if (!existing) return false;
  const now = when;
  const pad = n => String(n).padStart(2, '0');
  const rec = bill.recurrence || 'monthly';
  const period = rec === 'annual' ? String(now.getFullYear())
    : rec === 'monthly' ? `${now.getFullYear()}-${pad(now.getMonth()+1)}`
    : bill.due_date || `${now.getFullYear()}-${pad(now.getMonth()+1)}`;
  db.prepare('INSERT OR IGNORE INTO bill_payments (bill_id, period, paid_by) VALUES (?, ?, ?)').run(existing.id, period, by);
  broadcastSSE('bills', { action: 'reload' });
  return true;
}

// The period a payment counts for, matching the Bills screen: monthly = YYYY-MM,
// annual = YYYY, one-time = its due date.
function billPeriod(bill, when = new Date()) {
  const ym = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}`;
  return bill.recurrence === 'monthly' ? ym : bill.recurrence === 'annual' ? String(when.getFullYear()) : (bill.due_date || ym);
}

// Payment emails often arrive without a payee the AI could pull out ("Payment Processed
// for Georgia Natural Gas"). Fall back to finding a known bill's name in the text.
const billKey = s => ' ' + String(s || '').toLowerCase().replace(/&amp;/g, '&')
  .replace(/\.(com|net|org|io)\b/g, ' ').replace(/\b(llc|inc|corp|ltd)\b\.?/g, ' ')
  .replace(/[^a-z0-9&]+/g, ' ').trim() + ' ';
function billNamedIn(text) {
  const t = billKey(text);
  return db.prepare('SELECT * FROM bills WHERE active=1').all()
    .filter(b => billKey(b.name).trim().length >= 3 && t.includes(billKey(b.name)))
    .sort((a, b) => billKey(b.name).length - billKey(a.name).length)[0] || null;
}
// `when`: when the payment email arrived (a Date), so late retries land in the right month.
function payNamedBill(text, when = new Date(), by = '') {
  const bill = billNamedIn(text);
  if (!bill) return false;
  db.prepare('INSERT OR IGNORE INTO bill_payments (bill_id, period, paid_by) VALUES (?, ?, ?)').run(bill.id, billPeriod(bill, when), by);
  broadcastSSE('bills', { action: 'reload' });
  return true;
}

// Hourly + at startup:
//  1. Payment emails Kith couldn't match are retried by bill name, and cleared once matched.
//  2. Bills set to autopay count as paid once their due day has passed this month.
function reconcileBillPayments() {
  let n = 0;
  const sqlDate = s => new Date(String(s).replace(' ', 'T') + (String(s).includes('Z') ? '' : 'Z'));
  for (const u of db.prepare("SELECT id, subject, detail, sender, created_at FROM unmatched_confirmations WHERE type='payment'").all()) {
    if (payNamedBill(`${u.subject} ${u.detail}`, sqlDate(u.created_at), u.sender || '')) {
      db.prepare('DELETE FROM unmatched_confirmations WHERE id=?').run(u.id); n++;
    }
  }
  const now = new Date();
  const today = localDate();
  const add = db.prepare("INSERT OR IGNORE INTO bill_payments (bill_id, period, paid_by) VALUES (?, ?, 'autopay')");
  for (const b of db.prepare('SELECT * FROM bills WHERE active=1 AND autopay=1').all()) {
    const due = b.recurrence === 'one-time' ? b.due_date
      : b.recurrence === 'monthly' ? `${today.slice(0, 7)}-${String(Math.min(b.due_day || 1, 28)).padStart(2, '0')}` : '';
    if (due && due <= today) n += add.run(b.id, billPeriod(b, now)).changes;
  }
  if (n) { console.log(`[bills] reconciled ${n} payment(s)`); broadcastSSE('bills', { action: 'reload' }); }
}

// A payment/delivery confirmation email was detected but couldn't be matched to an
// existing bill/package. Previously this only hit the server console — logged here
// instead so it's actually visible (Inbox screen "Needs Review" section).
function logUnmatched(type, subject, detail, sender = '') {
  db.prepare('INSERT INTO unmatched_confirmations (type,subject,detail,sender) VALUES (?,?,?,?)').run(type, subject || '', detail || '', sender);
  broadcastSSE('unmatched', { action: 'reload' });
}
const { samePackage, DELIVERED_RE, emailUpdate } = require('./package-match');
// "Name <address>" of an IMAP envelope's sender, so a bill shows who said it was paid.
function emailSender(envelope) {
  const f = envelope?.from?.[0];
  if (!f?.address) return '';
  return (f.name ? `${f.name} <${f.address}>` : f.address).slice(0, 200);
}
const PAID_RE = /\b(payment received|payment confirmed|payment processed|payment accepted|payment successful|we received your payment|your payment.*processed|autopay.*confirmed|auto.?payment.*processed|thank you for your payment)\b/i;
const SHIPPING_RE = /\b(ship(?:ped|ping|ment)?|track(?:ing)?|deliver(?:y|ed|ing)?|package|dispatch(?:ed)?|arrival|in transit|out for delivery)\b/i;
const BILL_RE = /\b(bill|statement|invoice|payment due|amount due|minimum payment|your balance|autopay|auto-pay|past due|balance due)\b/i;
const APPT_RE = /\b(appointment|reservation|itinerary|check.in|boarding pass|your flight|your hotel|your trip|your stay|rsvp|your reservation|your booking|your event)\b/i;
let _scanInProgress = false;
// imapflow's own message is just "Command failed"; the useful part (e.g. AUTHENTICATIONFAILED:
// Invalid credentials) is on serverResponseCode / responseText.
const imapErrText = e => [e?.serverResponseCode, e?.responseText || e?.message || e].filter(Boolean).join(': ');

async function pollImap() {
  if (g('imap_enabled') !== '1') return;
  if (_scanInProgress) return; // don't overlap with manual 30-day scan
  const host = g('imap_host'), port = parseInt(g('imap_port') || '993');
  const user = g('imap_user'), pass = g('imap_pass');
  if (!host || !user || !pass) return;

  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const client = new ImapFlow({ host, port, secure: port === 993, auth: { user, pass }, logger: false });
  client.on('error', e => console.error('[imap]', e.message)); // an unhandled ImapFlow 'error' event kills the process
  const mbKey = `${user}:INBOX`;

  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    const since = new Date(Date.now() - 48 * 60 * 60 * 1000);
    try {
      for await (const msg of client.fetch({ since }, { uid: true, source: true, envelope: true })) {
        if (_uidSeen(msg.uid, mbKey)) continue;
        const subject = msg.envelope?.subject || '';
        const isDelivered = DELIVERED_RE.test(subject);
        const isPaid = !isDelivered && PAID_RE.test(subject);
        const isShipping = !isDelivered && SHIPPING_RE.test(subject);
        const isBill = !isDelivered && !isPaid && !isShipping && BILL_RE.test(subject);
        const isAppt = !isDelivered && !isPaid && !isShipping && !isBill && APPT_RE.test(subject);
        if (!isDelivered && !isPaid && !isShipping && !isBill && !isAppt) { _uidMark(msg.uid, mbKey); continue; }
        let body = '';
        try {
          const parsed = await simpleParser(msg.source);
          body = parsed.text || (parsed.html ? stripHtml(parsed.html) : '');
        } catch {}
        _uidMark(msg.uid, mbKey); // mark before AI calls so a crash doesn't cause infinite reprocessing

        if (isDelivered) {
          const pkg = await callAiForPackage(subject, body).catch(() => null);
          const resolved = autoDeliverPackage(pkg, subject); // subject alone can match (Amazon has no tracking #)
          console.log(`[imap] delivery confirmation: ${resolved ? 'marked delivered' : 'no matching package found'}`);
          if (!resolved) logUnmatched('delivery', subject, pkg?.is_shipping ? `${pkg.carrier || 'Unknown carrier'} ${pkg.tracking_number || ''}`.trim() : subject);
        } else if (isPaid) {
          const bill = await callAiForBill(subject, body).catch(() => null);
          const sent = msg.envelope?.date ? new Date(msg.envelope.date) : new Date();
          const from = emailSender(msg.envelope);
          const resolved = autoPayBill(bill, sent, from) || payNamedBill(`${subject} ${bill?.payee || ''}`, sent, from);
          console.log(`[imap] payment confirmation from ${from || 'unknown sender'}: ${resolved ? `marked paid — ${bill?.payee}` : 'no matching bill found'}`);
          if (!resolved) logUnmatched('payment', subject, bill?.payee ? `${bill.payee}${bill.amount ? ' — $' + Number(bill.amount).toFixed(2) : ''}` : subject, from);
        } else if (isShipping) {
          const [pkg, result] = await Promise.all([
            callAiForPackage(subject, body).catch(e => { console.error('[imap] pkg AI error:', e?.message); return null; }),
            callAiForEvent(subject, body).catch(() => null),
          ]);
          console.log(`[imap] shipping → AI pkg: ${JSON.stringify(pkg)}`);
          if (pkg?.is_shipping) {
            const inserted = upsertPackage(pkg, subject);
            console.log(`[imap] package: ${inserted ? 'inserted' : 'duplicate/updated'} ${pkg.carrier} ${pkg.tracking_number}`);
          } else { console.log(`[imap] AI said not shipping`); }
          if (result?.event_name && result?.event_date) {
            const dupInbox = db.prepare("SELECT id FROM inbox WHERE subject=? OR (event_name=? AND event_date=? AND event_name!='')").get(subject, result.event_name, result.event_date);
            if (!dupInbox) {
              db.prepare('INSERT INTO inbox (subject,event_name,event_date,event_time,recurrence,confidence) VALUES (?,?,?,?,?,?)')
                .run(subject, result.event_name, result.event_date, result.event_time || 'All day', result.recurrence || 'One-time', result.confidence || 'medium');
              broadcastSSE('inbox', { action: 'reload' });
            }
          }
        } else if (isBill) {
          const bill = await callAiForBill(subject, body).catch(e => { console.error('[imap] bill AI error:', e?.message); return null; });
          console.log(`[imap] bill → AI: ${JSON.stringify(bill)}`);
          if (insertBill(bill)) console.log(`[imap] inserted bill: ${bill.payee}`);
        } else if (isAppt) {
          const result = await callAiForEvent(subject, body).catch(() => null);
          if (result?.event_name && result?.event_date) {
            const dupInbox = db.prepare("SELECT id FROM inbox WHERE subject=? OR (event_name=? AND event_date=? AND event_name!='')").get(subject, result.event_name, result.event_date);
            if (!dupInbox) {
              db.prepare('INSERT INTO inbox (subject,event_name,event_date,event_time,recurrence,confidence) VALUES (?,?,?,?,?,?)')
                .run(subject, result.event_name, result.event_date, result.event_time || 'All day', result.recurrence || 'One-time', result.confidence || 'high');
              broadcastSSE('inbox', { action: 'reload' });
            }
          }
        }
        console.log(`[imap] done: ${subject}`);
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (e) {
    console.error('[imap]', imapErrText(e));
    try { client.close(); } catch {}
  }
}

let _lastImapPoll = 0;
cron.schedule('* * * * *', () => {
  if (g('imap_enabled') !== '1') return;
  if (_scanInProgress) return; // manual scan in progress, don't update timestamp
  const intervalMin = parseInt(g('imap_poll_interval') || '120') || 120;
  if (Date.now() - _lastImapPoll < intervalMin * 60 * 1000) return;
  _lastImapPoll = Date.now();
  pollImap().catch(() => { _lastImapPoll = 0; }); // reset on failure so next tick retries
});

// Catch-up scan on startup: the regular poll only looks back 48h, so any extended
// downtime (server crash, host reboot, etc.) leaves a gap the poll can't recover from.
// scanImap30Days looks back 30 days and skips already-processed UIDs (persisted in
// imap_processed_uids), so running it once at boot is safe and closes that gap.
if (g('imap_enabled') === '1') setTimeout(() => scanImap30Days().catch(() => {}), 5000);

async function scanImap30Days() {
  if (_scanInProgress) return;
  _scanInProgress = true;
  const summary = { packages: 0, bills: 0, events: 0, appointments: 0 };
  let client = null;
  try {
    const host = g('imap_host'), port = parseInt(g('imap_port') || '993');
    const user = g('imap_user'), pass = g('imap_pass');
    if (!host || !user || !pass) {
      broadcastSSE('scan_complete', { ...summary, error: 'no_credentials' });
      _scanInProgress = false;
      return;
    }
    const aiKey = g('ai_api_key') || g('anthropic_api_key') || process.env.ANTHROPIC_API_KEY || '';
    if (!aiKey) {
      broadcastSSE('scan_complete', { ...summary, error: 'no_ai_key' });
      _scanInProgress = false;
      return;
    }

    const { ImapFlow } = require('imapflow');
    const { simpleParser } = require('mailparser');
    client = new ImapFlow({ host, port, secure: port === 993, auth: { user, pass }, logger: false });
    client.on('error', e => console.error('[imap]', e.message)); // an unhandled ImapFlow 'error' event kills the process
    const mbKey = `${user}:INBOX`;

    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const batch = [];
    let truncated = false;

    try {
      for await (const msg of client.fetch({ since }, { uid: true, source: true, envelope: true })) {
        if (_uidSeen(msg.uid, mbKey)) continue;
        const subject = msg.envelope?.subject || '';
        const isDelivered = DELIVERED_RE.test(subject);
        const isPaid = !isDelivered && PAID_RE.test(subject);
        const isShipping = !isDelivered && SHIPPING_RE.test(subject);
        const isBill = !isDelivered && !isPaid && !isShipping && BILL_RE.test(subject);
        const isAppt = !isDelivered && !isPaid && !isShipping && !isBill && APPT_RE.test(subject);
        if (!isDelivered && !isPaid && !isShipping && !isBill && !isAppt) { _uidMark(msg.uid, mbKey); continue; }
        let body = '';
        try { const p = await simpleParser(msg.source); body = p.text || (p.html ? stripHtml(p.html) : ''); } catch {}
        _uidMark(msg.uid, mbKey);
        batch.push({ subject, isDelivered, isPaid, isShipping, isBill, isAppt, body, sent: msg.envelope?.date ? new Date(msg.envelope.date) : new Date(), from: emailSender(msg.envelope) });
        // Deliberately capped so one scan can't run for hours against a large
        // inbox — but that means a backlog past 50 matching messages is left
        // unprocessed with no signal to the user. Surface it via `truncated`
        // so the UI can tell them to just run the scan again to pick up more.
        if (batch.length >= 50) { truncated = true; break; }
      }
    } finally { lock.release(); }
    try { await client.logout(); } catch {}

    for (const { subject, isDelivered, isPaid, isShipping, isBill, isAppt, body, sent, from } of batch) {
      if (isDelivered) {
        const pkg = await callAiForPackage(subject, body).catch(() => null);
        const resolved = autoDeliverPackage(pkg, subject);
        if (resolved) summary.packages++;
        else logUnmatched('delivery', subject, pkg?.is_shipping ? `${pkg.carrier || 'Unknown carrier'} ${pkg.tracking_number || ''}`.trim() : subject);
      } else if (isPaid) {
        const bill = await callAiForBill(subject, body).catch(() => null);
        const resolved = autoPayBill(bill, sent, from) || payNamedBill(`${subject} ${bill?.payee || ''}`, sent, from);
        if (resolved) summary.bills++;
        else logUnmatched('payment', subject, bill?.payee ? `${bill.payee}${bill.amount ? ' — $' + Number(bill.amount).toFixed(2) : ''}` : subject, from);
      } else if (isShipping) {
        const [pkg, evt] = await Promise.all([
          callAiForPackage(subject, body).catch(() => null),
          callAiForEvent(subject, body).catch(() => null),
        ]);
        if (pkg?.is_shipping && upsertPackage(pkg, subject)) summary.packages++;
        // only add shipping emails to inbox if there's an actual calendar event (e.g. a delivery date confirmation)
        if (evt?.event_name && evt?.event_date) {
          const dup = db.prepare("SELECT id FROM inbox WHERE subject=? OR (event_name=? AND event_date=? AND event_name!='')").get(subject, evt.event_name, evt.event_date);
          if (!dup) {
            db.prepare('INSERT INTO inbox (subject,event_name,event_date,event_time,recurrence,confidence) VALUES (?,?,?,?,?,?)')
              .run(subject, evt.event_name, evt.event_date, evt.event_time || 'All day', evt.recurrence || 'One-time', evt.confidence || 'medium');
            summary.events++;
          }
        }
      } else if (isBill) {
        const bill = await callAiForBill(subject, body).catch(() => null);
        if (insertBill(bill)) {
          summary.bills++;
        }
      } else if (isAppt) {
        const result = await callAiForEvent(subject, body).catch(() => null);
        if (result?.event_name && result?.event_date) {
          const dup = db.prepare("SELECT id FROM inbox WHERE subject=? OR (event_name=? AND event_date=? AND event_name!='')").get(subject, result.event_name, result.event_date);
          if (!dup) {
            db.prepare('INSERT INTO inbox (subject,event_name,event_date,event_time,recurrence,confidence) VALUES (?,?,?,?,?,?)')
              .run(subject, result.event_name, result.event_date, result.event_time || 'All day', result.recurrence || 'One-time', result.confidence || 'high');
            summary.appointments++;
          }
        }
      }
    }

    if (summary.packages > 0) broadcastSSE('packages', { action: 'reload' });
    if (summary.bills > 0) broadcastSSE('bills', { action: 'reload' });
    if (summary.events + summary.appointments > 0) broadcastSSE('inbox', { action: 'reload' });
    console.log(`[imap scan] done — packages:${summary.packages} bills:${summary.bills} events:${summary.events} appointments:${summary.appointments}${truncated ? ' (truncated at 50)' : ''}`);
    summary.truncated = truncated;
  } catch (e) {
    console.error('[imap scan]', imapErrText(e));
    try { client?.close(); } catch {}
    broadcastSSE('scan_complete', { ...summary, error: e?.message || 'Scan failed' });
    return;
  } finally {
    _scanInProgress = false;
  }
  broadcastSSE('scan_complete', summary);
}

app.post('/api/imap/scan', requireAdmin, (req, res) => {
  if (_scanInProgress) return res.json({ ok: false, status: 'already_scanning' });
  scanImap30Days();
  res.json({ ok: true, status: 'scanning' });
});

// Payment/delivery confirmation emails that couldn't be matched to an existing bill/package
app.get('/api/unmatched', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM unmatched_confirmations WHERE dismissed=0 ORDER BY created_at DESC').all());
});
app.post('/api/unmatched/:id/dismiss', requireAuth, (req, res) => {
  db.prepare('UPDATE unmatched_confirmations SET dismissed=1 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

app.post('/api/imap/test', requireAdmin, async (req, res) => {
  const { host, port, user, pass } = req.body;
  if (!host || typeof host !== 'string') return res.status(400).json({ error: 'host required' });
  try { new URL(`https://${host}`); } catch { return res.status(400).json({ error: 'Invalid host' }); }
  if (/^(localhost|127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|0\.0\.0\.0|::1)/i.test(host)) {
    return res.status(400).json({ error: 'Host must not be a private/loopback address' });
  }
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({ host, port: parseInt(port || '993'), secure: parseInt(port || '993') === 993, auth: { user, pass }, logger: false, connectionTimeout: 8000 });
  client.on('error', e => console.error('[imap]', e.message)); // an unhandled ImapFlow 'error' event kills the process
  try {
    await client.connect();
    await client.logout();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e?.message || 'Connection failed' });
  }
});

// ── Routes: Data Export ───────────────────────────────────────────────────────
app.get('/api/export', requireAdmin, (req, res) => {
  try {
    const data = {
      exported_at: new Date().toISOString(),
      events:              db.prepare('SELECT * FROM events').all(),
      chores:              db.prepare('SELECT * FROM chores').all(),
      chore_completions:   db.prepare('SELECT * FROM chore_completions').all(),
      grocery:             db.prepare('SELECT * FROM grocery').all(),
      grocery_history:     db.prepare('SELECT * FROM grocery_history').all(),
      meals:               db.prepare('SELECT * FROM meals').all(),
      pantry_items:        db.prepare('SELECT * FROM pantry_items').all(),
      subscriptions:       db.prepare('SELECT * FROM subscriptions').all(),
      projects:            db.prepare('SELECT * FROM projects').all(),
      shared_lists:        db.prepare('SELECT * FROM shared_lists').all(),
      shared_list_items:   db.prepare('SELECT * FROM shared_list_items').all(),
      budget_categories:   db.prepare('SELECT * FROM budget_categories').all(),
      budget_entries:      db.prepare('SELECT * FROM budget_entries').all(),
      bills:               db.prepare('SELECT * FROM bills').all(),
      bill_payments:       db.prepare('SELECT * FROM bill_payments').all(),
      vehicles:            db.prepare('SELECT * FROM vehicles').all(),
      vehicle_services:    db.prepare('SELECT * FROM vehicle_services').all(),
      vehicle_mileage:     db.prepare('SELECT * FROM vehicle_mileage').all(),
      home_appliances:     db.prepare('SELECT * FROM home_appliances').all(),
      home_consumables:    db.prepare('SELECT * FROM home_consumables').all(),
      home_maintenance:    db.prepare('SELECT * FROM home_maintenance').all(),
      home_repairs:        db.prepare('SELECT * FROM home_repairs').all(),
      emergency_info:      db.prepare('SELECT * FROM emergency_info').all(),
      family_members:      db.prepare('SELECT id,name,color,initials,birthday,monthly_goal,reward,family_role,created_at FROM family_members').all(),
      member_health:       db.prepare('SELECT * FROM member_health').all(),
      contacts:            db.prepare('SELECT * FROM contacts').all(),
      pets:                db.prepare('SELECT * FROM pets').all(),
      pet_records:         db.prepare('SELECT * FROM pet_records').all(),
      recipes:             db.prepare('SELECT * FROM recipes').all(),
      notes:               db.prepare('SELECT * FROM notes').all(),
      bookmarks:           db.prepare('SELECT * FROM bookmarks').all(),
      countdowns:          db.prepare('SELECT * FROM countdowns').all(),
      goals:               db.prepare('SELECT * FROM household_goals').all(),
      messages:            db.prepare('SELECT * FROM messages').all(),
      packages:            db.prepare('SELECT * FROM packages').all(),
      polls:               db.prepare('SELECT * FROM polls').all(),
      school_classes:      db.prepare('SELECT * FROM school_classes').all(),
      school_members:      db.prepare('SELECT * FROM school_members').all(),
      ics_sources:         db.prepare('SELECT * FROM ics_sources').all(),
      recently_added:      db.prepare('SELECT * FROM recently_added').all(),
      ha_events:           db.prepare('SELECT * FROM ha_events').all(),
    };
    res.setHeader('Content-Disposition', 'attachment; filename="kith-export.json"');
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Debug endpoints (admin-only) ──────────────────────────────────────────────
app.get('/api/debug/homey-status', requireAdmin, (req, res) => {
  const configuredUids = g('homey_person_devices').split(',').map(s => s.trim()).filter(Boolean);
  res.json({
    socket_connected: _homeySocket?.connected ?? false,
    socket_id: _homeySocket?.id ?? null,
    homey_url: g('homey_url') ? '[set]' : '[not set]',
    configured_uids: configuredUids,
    presence_map: _homeyPresence,
    names_map: _homeyNames,
  });
});

// ── SPA fallback ──────────────────────────────────────────────────────────────
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'dist', 'index.html')));

// Final error handler: body-parser errors keep their 4xx status, everything else is a 500.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : err.message });
});

try { reconcileDeliveredPackages(); } catch (err) { console.error('[packages] reconcile failed:', err.message); }
runHaParcelSync(); setInterval(runHaParcelSync, 10 * 60 * 1000);
try { reconcileBillPayments(); } catch (err) { console.error('[bills] reconcile failed:', err.message); }
// Names saved from web pages and emails sometimes kept HTML codes ("Trap &amp; Bucket").
try {
  let fixed = 0;
  for (const [table, col] of [['chores', 'name'], ['wishlist_items', 'name']]) {
    const upd = db.prepare(`UPDATE ${table} SET ${col}=? WHERE id=?`);
    for (const r of db.prepare(`SELECT id, ${col} AS v FROM ${table} WHERE ${col} LIKE '%&%;%'`).all()) {
      const clean = decodeXmlEntities(r.v);
      if (clean !== r.v) fixed += upd.run(clean, r.id).changes;
    }
  }
  if (fixed) console.log(`[names] decoded HTML codes in ${fixed} name(s)`);
} catch (err) { console.error('[names] decode failed:', err.message); }
app.listen(PORT, () => console.log(`Kith running → http://localhost:${PORT}`));
