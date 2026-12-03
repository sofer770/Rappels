// שרת התזכורות: מגיש את האפליקציה, שומר מתי לשלוח כל התראה, ושולח Web Push בזמן.
// כל המידע נשמר ב-Durable Object אחד (SQLite). שעון מעורר (alarm) מעיר אותו בדיוק בזמן ההתראה הבאה,
// ו-cron כל דקה הוא גיבוי.
import { generateVapid, sendPush } from './push.js';
import { verifyGoogle } from './google.js';
import { initStats, hit, bump, checkPw, setPw, report, prune, resetStats } from './stats.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
      const hub = env.HUB.get(env.HUB.idFromName('main'));
      // מדינה (לפי Cloudflare) לסטטיסטיקה בלבד; כתובת ה-IP לא נשמרת
      if (url.pathname === '/api/hit') {
        const h = new Headers(req.headers);
        h.set('x-tz-country', (req.cf && req.cf.country) || '');
        return hub.fetch(new Request(req, { headers: h }));
      }
      return hub.fetch(req);
    }
    const res = await env.ASSETS.fetch(req);
    if (url.pathname === '/sw.js' || url.pathname.endsWith('.html') || url.pathname === '/') {
      const r = new Response(res.body, res);
      r.headers.set('Cache-Control', 'no-cache');
      return r;
    }
    return res;
  },
  async scheduled(_ev, env, ctx) {
    const hub = env.HUB.get(env.HUB.idFromName('main'));
    ctx.waitUntil(hub.fetch('https://hub/api/_tick', { method: 'POST' }));
  }
};

const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function rid(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return [...a].map((x) => ABC[x % 62]).join(''); }
const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_JOBS = 400;
const SERVER_VERSION = '2026-12-03a'; // מאפשר לבדוק שהשרת באמת עודכן

export class Hub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, secret TEXT, sub TEXT, created INTEGER, seen INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (device TEXT, t INTEGER, payload TEXT)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS jobs_t ON jobs(t)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS jobs_d ON jobs(device)`);
    // סנכרון בין מכשירים: קבוצה = כמה מכשירים של אותו אדם, מחוברים בקוד
    this.sql.exec(`CREATE TABLE IF NOT EXISTS groups (gid TEXT PRIMARY KEY, key TEXT, created INTEGER, seen INTEGER)`);
    // מכשירי המנהל: קבוצת סנכרון שכל המכשירים בה לא נספרים בסטטיסטיקה
    try { this.sql.exec('ALTER TABLE groups ADD COLUMN notrack INTEGER DEFAULT 0'); } catch (e) {}
    this.sql.exec(`CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, gid TEXT, exp INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS items (gid TEXT, id TEXT, data TEXT, updated INTEGER, deleted INTEGER, seq INTEGER, PRIMARY KEY (gid, id))`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS items_s ON items(gid, seq)`);
    // התחברות עם Google: חשבון (טביעת אצבע של המזהה ב-Google) -> קבוצת סנכרון
    this.sql.exec(`CREATE TABLE IF NOT EXISTS accounts (acc TEXT PRIMARY KEY, gid TEXT, created INTEGER, seen INTEGER)`);
    // מסירה מהדפדפן לתוכנה/אפליקציה: מזהה חד-פעמי אקראי שהמכשיר יצר -> החשבון שנכנס בדפדפן
    this.sql.exec(`CREATE TABLE IF NOT EXISTS links (nonce TEXT PRIMARY KEY, acc TEXT, email TEXT, exp INTEGER)`);
    initStats(this.sql);
  }

  kvGet(k) {
    const rows = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray();
    return rows.length ? rows[0].v : null;
  }
  kvSet(k, v) { this.sql.exec('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, v); }

  async vapid() {
    if (this._vapid) return this._vapid;
    let v = this.kvGet('vapid');
    if (!v) { v = JSON.stringify(await generateVapid()); this.kvSet('vapid', v); }
    this._vapid = JSON.parse(v);
    return this._vapid;
  }
  subject() { return 'https://' + (this.kvGet('host') || 'tz.el-habriut.co.il'); }

  auth(id, secret, create) {
    if (!ID_RE.test(id || '') || !ID_RE.test(secret || '')) return 'bad';
    const rows = this.sql.exec('SELECT secret FROM devices WHERE id = ?', id).toArray();
    if (!rows.length) {
      if (!create) return 'missing';
      this.sql.exec('INSERT INTO devices (id, secret, sub, created, seen) VALUES (?, ?, NULL, ?, ?)', id, secret, Date.now(), Date.now());
      return 'ok';
    }
    return rows[0].secret === secret ? 'ok' : 'forbidden';
  }

  // ---------- סנכרון תזכורות בין מכשירים ----------
  groupAuth(gid, key) {
    if (!ID_RE.test(gid || '') || !ID_RE.test(key || '')) return false;
    const r = this.sql.exec('SELECT key FROM groups WHERE gid = ?', gid).toArray();
    if (!r.length || r[0].key !== key) return false;
    this.sql.exec('UPDATE groups SET seen = ? WHERE gid = ?', Date.now(), gid);
    return true;
  }
  newCode(gid) {
    const now = Date.now();
    this.sql.exec('DELETE FROM codes WHERE exp < ?', now);
    for (let i = 0; i < 20; i++) {
      const a = new Uint32Array(1); crypto.getRandomValues(a);
      const code = String(a[0] % 1000000).padStart(6, '0');
      if (this.sql.exec('SELECT 1 FROM codes WHERE code = ?', code).toArray().length) continue;
      this.sql.exec('INSERT INTO codes (code, gid, exp) VALUES (?, ?, ?)', code, gid, now + 15 * 60000);
      return code;
    }
    throw new Error('no code');
  }
  group(op, b) {
    const now = Date.now();
    if (op === 'create') {
      if (!ID_RE.test(b.gid || '') || !ID_RE.test(b.key || '')) return json({ error: 'bad' }, 400);
      const ex = this.sql.exec('SELECT key FROM groups WHERE gid = ?', b.gid).toArray();
      if (ex.length && ex[0].key !== b.key) return json({ error: 'forbidden' }, 403);
      if (!ex.length) this.sql.exec('INSERT INTO groups (gid, key, created, seen) VALUES (?, ?, ?, ?)', b.gid, b.key, now, now);
      return json({ ok: true, code: this.newCode(b.gid) });
    }
    if (op === 'join') {
      const code = String(b.code || '').replace(/\D/g, '');
      // הגנה מניחוש: לכל היותר 30 ניסיונות כושלים בדקה לכל השרת
      const fails = JSON.parse(this.kvGet('joinFails') || '[]').filter((t) => t > now - 60000);
      if (fails.length >= 30) return json({ error: 'busy' }, 429);
      const r = this.sql.exec('SELECT gid FROM codes WHERE code = ? AND exp > ?', code, now).toArray();
      if (!r.length) { fails.push(now); this.kvSet('joinFails', JSON.stringify(fails)); return json({ error: 'code' }, 404); }
      this.sql.exec('DELETE FROM codes WHERE code = ?', code);
      const g = this.sql.exec('SELECT gid, key FROM groups WHERE gid = ?', r[0].gid).one();
      return json({ ok: true, gid: g.gid, key: g.key });
    }
    if (!this.groupAuth(b.gid, b.key)) return json({ error: 'forbidden' }, 403);
    if (op === 'code') return json({ ok: true, code: this.newCode(b.gid) });
    if (op === 'push') {
      let n = 0, seq = Number(this.kvGet('seq') || 0);
      for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, 500)) {
        if (!it || typeof it.id !== 'string' || it.id.length > 80) continue;
        const up = Math.min(Number(it.updated) || 0, now + 60000);
        const cur = this.sql.exec('SELECT updated FROM items WHERE gid = ? AND id = ?', b.gid, it.id).toArray();
        if (cur.length && cur[0].updated >= up) continue;
        const data = it.deleted ? null : JSON.stringify(it.data || null);
        if (data && data.length > 350000) continue;
        this.sql.exec('INSERT OR REPLACE INTO items (gid, id, data, updated, deleted, seq) VALUES (?, ?, ?, ?, ?, ?)', b.gid, it.id, data, up, it.deleted ? 1 : 0, ++seq);
        n++;
      }
      this.kvSet('seq', String(seq));
      return json({ ok: true, saved: n, seq });
    }
    if (op === 'notrack') {
      this.sql.exec('UPDATE groups SET notrack = ? WHERE gid = ?', b.on ? 1 : 0, b.gid);
      return json({ ok: true, notrack: !!b.on });
    }
    if (op === 'pull') {
      const since = Number(b.since) || 0;
      const nt = !!this.sql.exec('SELECT notrack FROM groups WHERE gid = ?', b.gid).one().notrack;
      const rows = this.sql.exec('SELECT id, data, updated, deleted, seq FROM items WHERE gid = ? AND seq > ? ORDER BY seq LIMIT 300', b.gid, since).toArray();
      return json({ ok: true, items: rows.map((r) => ({ id: r.id, data: r.data ? JSON.parse(r.data) : null, updated: r.updated, deleted: !!r.deleted })), more: rows.length === 300, seq: rows.length ? rows[rows.length - 1].seq : since, notrack: nt });
    }
    if (op === 'devices') {
      return json({ ok: true, count: this.sql.exec('SELECT COUNT(*) AS c FROM items WHERE gid = ?', b.gid).one().c });
    }
    return json({ error: 'not_found' }, 404);
  }

  // ---------- התחברות עם Google ----------
  clientIds() {
    return String((this.env && this.env.GOOGLE_CLIENT_ID) || '').split(/[\s,]+/).filter(Boolean);
  }
  async accOf(token) {
    const ids = this.clientIds();
    if (!ids.length) { const e = new Error('no_client'); e.code = 'no_client'; throw e; }
    const g = await verifyGoogle(token, ids);
    const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('tz-acc:' + g.sub));
    return { acc: [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join(''), email: g.email };
  }
  // מחזיר את קבוצת הסנכרון של החשבון. חשבון חדש מאמץ את הקבוצה שהמכשיר כבר נמצא בה (אם יש), אחרת נוצרת חדשה.
  bindAccount(acc, gid, key) {
    const now = Date.now();
    const row = this.sql.exec('SELECT gid FROM accounts WHERE acc = ?', acc).toArray();
    if (row.length) {
      const g = this.sql.exec('SELECT gid, key FROM groups WHERE gid = ?', row[0].gid).toArray();
      if (g.length) {
        this.sql.exec('UPDATE accounts SET seen = ? WHERE acc = ?', now, acc);
        this.sql.exec('UPDATE groups SET seen = ? WHERE gid = ?', now, g[0].gid);
        return { gid: g[0].gid, key: g[0].key };
      }
    }
    let out;
    if (gid && this.groupAuth(gid, key)) out = { gid, key };
    else {
      out = { gid: rid(22), key: rid(32) };
      this.sql.exec('INSERT INTO groups (gid, key, created, seen) VALUES (?, ?, ?, ?)', out.gid, out.key, now, now);
    }
    this.sql.exec('INSERT OR REPLACE INTO accounts (acc, gid, created, seen) VALUES (?, ?, ?, ?)', acc, out.gid, now, now);
    return out;
  }
  async auth2(op, b) {
    const now = Date.now();
    this.sql.exec('DELETE FROM links WHERE exp < ?', now);
    if (op === 'google') {
      const a = await this.accOf(b.cred);
      // נכנסו בדפדפן בשביל תוכנה/אפליקציה אחרת: שומרים עד שהיא תאסוף
      if (b.nonce) {
        if (!ID_RE.test(b.nonce)) return json({ error: 'bad' }, 400);
        this.sql.exec('INSERT OR REPLACE INTO links (nonce, acc, email, exp) VALUES (?, ?, ?, ?)', b.nonce, a.acc, a.email, now + 15 * 60000);
        return json({ ok: true, handoff: true, email: a.email });
      }
      return json({ ok: true, email: a.email, ...this.bindAccount(a.acc, b.gid, b.key) });
    }
    if (op === 'claim') {
      if (!ID_RE.test(b.nonce || '')) return json({ error: 'bad' }, 400);
      const r = this.sql.exec('SELECT acc, email FROM links WHERE nonce = ?', b.nonce).toArray();
      if (!r.length) return json({ ok: true, pending: true });
      this.sql.exec('DELETE FROM links WHERE nonce = ?', b.nonce);
      return json({ ok: true, email: r[0].email, ...this.bindAccount(r[0].acc, b.gid, b.key) });
    }
    return json({ error: 'not_found' }, 404);
  }

  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api\//, '');
    try {
      if (path === 'key') {
        if (url.hostname !== 'hub') this.kvSet('host', url.hostname);
        return json({ key: (await this.vapid()).publicKey });
      }
      if (path === 'health') {
        const d = this.sql.exec('SELECT COUNT(*) AS c FROM devices').one().c;
        const j = this.sql.exec('SELECT COUNT(*) AS c FROM jobs').one().c;
        return json({ ok: true, version: SERVER_VERSION, devices: d, jobs: j, alarm: await this.state.storage.getAlarm() });
      }
      if (req.method !== 'POST') return json({ error: 'method' }, 405);
      if (path === '_tick') { const n = await this.run(); return json({ sent: n }); }

      const text = await req.text();
      if (text.length > 400000) return json({ error: 'too_big' }, 413);
      const body = JSON.parse(text || '{}');

      if (path.startsWith('group/')) return this.group(path.slice(6), body);
      if (path.startsWith('auth/')) {
        try { return await this.auth2(path.slice(5), body); }
        catch (e) { return json({ error: typeof e.code === 'string' ? e.code : 'auth', detail: String(e && e.message || e) }, e.code === 'no_client' ? 503 : 403); }
      }

      // ---------- סטטיסטיקה ----------
      if (path === 'hit') {
        hit(this.sql, body, req.headers.get('x-tz-country'));
        return json({ ok: true });
      }
      if (path === 'stats' || path === 'stats/password' || path === 'stats/reset') {
        const st = await checkPw(this, body.pw, body.user);
        if (st === 'busy') return json({ error: 'busy' }, 429);
        if (st === 'setup') {
          // בפעם הראשונה: מי שנכנס לעמוד בוחר את הסיסמה
          if (path !== 'stats/password') return json({ setup: true });
          if (!(await setPw(this, body.newPw, body.newUser))) return json({ error: 'short' }, 400);
          return json({ ok: true, data: report(this.sql) });
        }
        if (st !== 'ok') return json({ error: 'wrong' }, 403);
        if (path === 'stats/reset') resetStats(this.sql);
        if (path === 'stats/password') {
          if (this.env && this.env.STATS_PASSWORD) return json({ error: 'env' }, 400);
          if (!(await setPw(this, body.newPw, body.newUser))) return json({ error: 'short' }, 400);
        }
        return json({ ok: true, data: report(this.sql) });
      }

      if (path === 'sync') {
        const a = this.auth(body.id, body.secret, true);
        if (a !== 'ok') return json({ error: a }, a === 'forbidden' ? 403 : 400);
        if (body.sub) {
          const s = body.sub;
          if (!s.endpoint || !/^https:\/\//.test(s.endpoint) || !s.keys || !s.keys.p256dh || !s.keys.auth) return json({ error: 'bad_sub' }, 400);
          this.sql.exec('UPDATE devices SET sub = ? WHERE id = ?', JSON.stringify({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }), body.id);
        }
        this.sql.exec('UPDATE devices SET seen = ? WHERE id = ?', Date.now(), body.id);
        const now = Date.now();
        const jobs = Array.isArray(body.jobs) ? body.jobs.slice(0, MAX_JOBS) : [];
        // בדיקות שתוזמנו ("בדיקה בעוד 30 שניות") נשארות גם כשהאפליקציה מסתנכרנת בינתיים
        this.sql.exec(`DELETE FROM jobs WHERE device = ? AND t > ? AND payload NOT LIKE '%"kind":"test"%'`, body.id, now - 5000);
        let n = 0;
        for (const j of jobs) {
          const t = Number(j.t);
          if (!Number.isFinite(t) || t < now - 60000 || t > now + 800 * 86400000) continue;
          const p = {
            t, rid: String(j.rid || '').slice(0, 64), occ: Number(j.occ) || t, kind: String(j.kind || 'main').slice(0, 10),
            title: String(j.title || 'תזכורת').slice(0, 200), body: String(j.body || '').slice(0, 400), sound: String(j.sound || '').slice(0, 20)
          };
          this.sql.exec('INSERT INTO jobs (device, t, payload) VALUES (?, ?, ?)', body.id, Math.max(t, now), JSON.stringify(p));
          n++;
        }
        await this.reschedule();
        return json({ ok: true, jobs: n, push: !!this.sql.exec('SELECT sub FROM devices WHERE id = ?', body.id).one().sub });
      }

      if (path === 'test') {
        const a = this.auth(body.id, body.secret, false);
        if (a !== 'ok') return json({ error: a }, 403);
        const delay = Math.min(300, Math.max(0, Number(body.delay) || 0));
        const t = Date.now() + delay * 1000;
        const p = { t, rid: 'test', occ: t, kind: 'test', title: 'בדיקת התראה ✓', body: 'אם ההודעה הזו קפצה, התזכורות יגיעו גם כשהאפליקציה סגורה.', sound: '' };
        this.sql.exec('INSERT INTO jobs (device, t, payload) VALUES (?, ?, ?)', body.id, t, JSON.stringify(p));
        if (delay === 0) { await this.run(); return json({ ok: true, sent: true, status: this.lastStatus || null }); }
        await this.reschedule();
        return json({ ok: true, at: t });
      }

      if (path === 'status') {
        const a = this.auth(body.id, body.secret, false);
        if (a !== 'ok') return json({ ok: false, error: a });
        const d = this.sql.exec('SELECT sub, seen FROM devices WHERE id = ?', body.id).one();
        const jobs = this.sql.exec('SELECT COUNT(*) AS c, MIN(t) AS t FROM jobs WHERE device = ?', body.id).one();
        let host = null; try { host = d.sub ? new URL(JSON.parse(d.sub).endpoint).host : null; } catch (e) {}
        const last = this.kvGet('st:' + body.id);
        return json({ ok: true, now: Date.now(), hasSub: !!d.sub, host, seen: d.seen, jobs: jobs.c, next: jobs.t, last: last ? JSON.parse(last) : null });
      }

      if (path === 'forget') {
        const a = this.auth(body.id, body.secret, false);
        if (a !== 'ok') return json({ error: a }, 403);
        this.sql.exec('DELETE FROM jobs WHERE device = ?', body.id);
        this.sql.exec('DELETE FROM devices WHERE id = ?', body.id);
        this.sql.exec('DELETE FROM kv WHERE k = ?', 'st:' + body.id);
        return json({ ok: true });
      }
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      return json({ error: 'server', detail: String(e && e.message || e) }, 500);
    }
  }

  async reschedule() {
    const row = this.sql.exec('SELECT MIN(t) AS t FROM jobs').one();
    if (!row || row.t == null) return;
    const want = Math.max(row.t, Date.now() + 200);
    const cur = await this.state.storage.getAlarm();
    if (cur == null || cur > want || cur < Date.now() - 60000) await this.state.storage.setAlarm(want);
  }

  async alarm() {
    await this.run();
  }

  async run() {
    const now = Date.now();
    const due = this.sql.exec(
      `SELECT jobs.rowid AS rid, jobs.device AS device, jobs.t AS t, jobs.payload AS payload, devices.sub AS sub
       FROM jobs JOIN devices ON devices.id = jobs.device WHERE jobs.t <= ? ORDER BY jobs.t LIMIT 300`, now + 1000).toArray();
    // משימות של מכשירים שנמחקו
    this.sql.exec('DELETE FROM jobs WHERE t <= ? AND device NOT IN (SELECT id FROM devices)', now + 1000);
    let sent = 0;
    if (due.length) {
      const vapid = await this.vapid();
      const subject = this.subject();
      const dead = new Set();
      for (let i = 0; i < due.length; i += 20) {
        await Promise.all(due.slice(i, i + 20).map(async (j) => {
          this.sql.exec('DELETE FROM jobs WHERE rowid = ?', j.rid);
          if (!j.sub || now - j.t > 12 * 3600000) return;
          try {
            const sub = JSON.parse(j.sub);
            const r = await sendPush(sub, JSON.parse(j.payload), vapid, subject);
            const st = r.status;
            this.lastStatus = st;
            this.kvSet('st:' + j.device, JSON.stringify({ at: Date.now(), status: st, text: r.text, host: new URL(sub.endpoint).host }));
            if (st === 404 || st === 410) dead.add(j.device);
            else if (st < 300) { sent++; bump(this.sql, 'push'); }
          } catch (e) {
            this.lastStatus = String(e && e.message || e);
            this.kvSet('st:' + j.device, JSON.stringify({ at: Date.now(), status: 0, text: this.lastStatus }));
          }
        }));
      }
      for (const d of dead) this.sql.exec('UPDATE devices SET sub = NULL WHERE id = ?', d);
    }
    // ניקוי מכשירים שלא נראו שנה
    this.sql.exec('DELETE FROM devices WHERE seen < ?', now - 365 * 86400000);
    prune(this.sql);
    const next = this.sql.exec('SELECT MIN(t) AS t FROM jobs').one();
    if (next && next.t != null) await this.state.storage.setAlarm(Math.max(next.t, Date.now() + 200));
    return sent;
  }
}
