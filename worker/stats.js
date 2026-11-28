// סטטיסטיקת שימוש אנונימית: כניסות, הורדות, התקנות וסוגי מכשירים.
// נשמרים רק מונים לפי יום ומזהה אקראי של מכשיר (בלי תוכן תזכורות ובלי פרטים אישיים).

const ONE = (list) => new Set(list);
const EV = ONE(['visit', 'download', 'install', 'optout', 'optin']);
const PAGE = ONE(['app', 'download']);
const KIND = ONE(['web', 'pwa', 'android-app', 'windows-app']);
const OS = ONE(['android', 'ios', 'windows', 'mac', 'linux', 'chromeos', 'other']);
const BR = ONE(['chrome', 'safari', 'edge', 'firefox', 'samsung', 'xiaomi', 'opera', 'app', 'other']);
const DEV = ONE(['phone', 'tablet', 'computer']);
const X = ONE(['', 'android', 'windows', 'ios', 'web', 'pwa', 'android-app', 'windows-app']);
const VID_RE = /^v[0-9a-f]{24}$/;
const pick = (set, v, def) => (set.has(v) ? v : def);

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' });
export const dayOf = (t) => dayFmt.format(new Date(t));

export function initStats(sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS st_count (day TEXT, ev TEXT, os TEXT, kind TEXT, x TEXT, n INTEGER, PRIMARY KEY (day, ev, os, kind, x))`);
  sql.exec(`CREATE TABLE IF NOT EXISTS st_vis (vid TEXT PRIMARY KEY, first INTEGER, last INTEGER, os TEXT, kind TEXT, br TEXT, dev TEXT, country TEXT, installed TEXT)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS st_uday (day TEXT, vid TEXT, PRIMARY KEY (day, vid))`);
  // מכשירים שלא נספרים (המכשירים של בעל האפליקציה)
  sql.exec(`CREATE TABLE IF NOT EXISTS st_excl (vid TEXT PRIMARY KEY, at INTEGER)`);
}

// איפוס הספירה (כניסות, הורדות, התקנות). המכשירים שסומנו "לא לספור" נשארים מסומנים.
export function resetStats(sql) {
  sql.exec(`DELETE FROM st_count WHERE ev <> 'push'`);
  sql.exec('DELETE FROM st_vis');
  sql.exec('DELETE FROM st_uday');
}

export function bump(sql, ev, os = '', kind = '', x = '', n = 1, t = Date.now()) {
  sql.exec(`INSERT INTO st_count (day, ev, os, kind, x, n) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (day, ev, os, kind, x) DO UPDATE SET n = n + excluded.n`, dayOf(t), ev, os, kind, x, n);
}

export function hit(sql, b, country) {
  const ev = b && b.ev;
  if (!EV.has(ev)) return false;
  const os = pick(OS, b.os, 'other'), kind = pick(KIND, b.kind, 'web'), br = pick(BR, b.br, 'other'), dev = pick(DEV, b.dev, 'computer');
  const x = ev === 'visit' ? pick(PAGE, b.page, 'app') : pick(X, b.x, '');
  const cc = /^[A-Z]{2}$/.test(country || '') ? country : '';
  const now = Date.now(), day = dayOf(now);
  const vid = VID_RE.test(b.vid || '') ? b.vid : null;
  if (ev === 'optout' || ev === 'optin') {
    if (!vid) return false;
    if (ev === 'optin') { sql.exec('DELETE FROM st_excl WHERE vid = ?', vid); return true; }
    sql.exec('INSERT OR REPLACE INTO st_excl (vid, at) VALUES (?, ?)', vid, now);
    sql.exec('DELETE FROM st_vis WHERE vid = ?', vid);
    sql.exec('DELETE FROM st_uday WHERE vid = ?', vid);
    return true;
  }
  if (vid && sql.exec('SELECT 1 FROM st_excl WHERE vid = ?', vid).toArray().length) return true;
  if (vid) {
    const cur = sql.exec('SELECT installed FROM st_vis WHERE vid = ?', vid).toArray();
    if (cur.length && ev === 'install') {
      const have = (cur[0].installed || '').split(',').filter(Boolean);
      if (have.includes(x)) return true; // התקנה כבר נספרה למכשיר הזה
      have.push(x);
      sql.exec('UPDATE st_vis SET installed = ? WHERE vid = ?', have.join(','), vid);
    }
    if (!cur.length) {
      sql.exec('INSERT INTO st_vis (vid, first, last, os, kind, br, dev, country, installed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        vid, now, now, os, kind, br, dev, cc, ev === 'install' ? x : '');
    } else {
      sql.exec('UPDATE st_vis SET last = ?, os = ?, kind = ?, br = ?, dev = ?, country = CASE WHEN ? = \'\' THEN country ELSE ? END WHERE vid = ?',
        now, os, kind, br, dev, cc, cc, vid);
    }
    sql.exec('INSERT OR IGNORE INTO st_uday (day, vid) VALUES (?, ?)', day, vid);
  }
  bump(sql, ev, os, kind, x);
  return true;
}

// ---------- סיסמה לעמוד הסטטיסטיקה ----------
async function sha(s) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// מחזיר 'ok' / 'setup' (עוד לא נקבעה סיסמה) / 'wrong' / 'busy'
const normUser = (u) => (typeof u === 'string' ? u.trim().toLowerCase() : '');

export async function checkPw(hub, pw, user) {
  const now = Date.now();
  const fails = JSON.parse(hub.kvGet('statsFails') || '[]').filter((t) => t > now - 10 * 60000);
  if (fails.length >= 10) return 'busy';
  const envPw = hub.env && hub.env.STATS_PASSWORD;
  const saved = hub.kvGet('statsPw');
  if (!envPw && !saved) return 'setup';
  if (typeof pw !== 'string' || !pw) return 'wrong'; // בלי סיסמה בכלל: לא נספר כניסיון כושל
  const u = normUser(user);
  let ok = false;
  if (envPw) {
    const envUser = normUser(hub.env.STATS_USER || '');
    ok = same(await sha(pw), await sha(envPw)) && (!envUser || same(await sha(u), await sha(envUser)));
  } else {
    const s = JSON.parse(saved);
    // שם המשתמש נבדק יחד עם הסיסמה. סיסמה ישנה בלי שם משתמש: הכניסה הראשונה עם סיסמה נכונה קובעת את השם.
    ok = same(await sha(s.salt + pw), s.hash) && (!s.user || same(await sha(s.salt + u), await sha(s.salt + s.user)));
    if (ok && !s.user && u) { s.user = u; hub.kvSet('statsPw', JSON.stringify(s)); }
  }
  if (!ok) { fails.push(now); hub.kvSet('statsFails', JSON.stringify(fails)); return 'wrong'; }
  return 'ok';
}

export async function setPw(hub, pw, user) {
  if (typeof pw !== 'string' || pw.length < 6 || pw.length > 200) return false;
  const u = normUser(user);
  if (u.length < 2 || u.length > 60) return false;
  const a = new Uint8Array(16); crypto.getRandomValues(a);
  const salt = [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
  hub.kvSet('statsPw', JSON.stringify({ salt, user: u, hash: await sha(salt + pw) }));
  return true;
}

// ---------- איסוף הנתונים לעמוד ----------
export function report(sql) {
  const now = Date.now();
  const today = dayOf(now);
  const back = (d) => dayOf(now - d * 86400000);
  const d7 = back(6), d30 = back(29);
  const one = (q, ...a) => sql.exec(q, ...a).one();
  const all = (q, ...a) => sql.exec(q, ...a).toArray();
  const sum = (ev, from) => one(`SELECT COALESCE(SUM(n), 0) AS n FROM st_count WHERE ev = ? AND day >= ?`, ev, from || '0000').n;
  const uniq = (from) => one('SELECT COUNT(DISTINCT vid) AS n FROM st_uday WHERE day >= ?', from).n;
  const group = (q, ...a) => Object.fromEntries(all(q, ...a).map((r) => [r.k || '', r.n]));

  // סדרה יומית ל-30 יום אחרונים
  const days = [];
  for (let i = 29; i >= 0; i--) days.push(back(i));
  const byDay = (ev) => group(`SELECT day AS k, SUM(n) AS n FROM st_count WHERE ev = ? AND day >= ? GROUP BY day`, ev, d30);
  const vDay = group('SELECT day AS k, COUNT(*) AS n FROM st_uday WHERE day >= ? GROUP BY day', d30);
  const vw = byDay('visit'), dl = byDay('download'), ins = byDay('install'), pu = byDay('push');

  const first = one('SELECT MIN(day) AS d FROM st_count').d;
  return {
    now, today, since: first,
    visitors: { today: uniq(today), d7: uniq(d7), d30: uniq(d30), all: one('SELECT COUNT(*) AS n FROM st_vis').n },
    views: { today: sum('visit', today), d7: sum('visit', d7), d30: sum('visit', d30), all: sum('visit') },
    downloads: {
      today: sum('download', today), d7: sum('download', d7), d30: sum('download', d30), all: sum('download'),
      byTarget: group(`SELECT x AS k, SUM(n) AS n FROM st_count WHERE ev = 'download' GROUP BY x`)
    },
    installs: {
      today: sum('install', today), d7: sum('install', d7), d30: sum('install', d30), all: sum('install'),
      byKind: group(`SELECT x AS k, SUM(n) AS n FROM st_count WHERE ev = 'install' GROUP BY x`)
    },
    pages: group(`SELECT x AS k, SUM(n) AS n FROM st_count WHERE ev = 'visit' GROUP BY x`),
    // פילוח המכשירים (כל מכשיר נספר פעם אחת, לפי הפעם האחרונה שנכנס)
    devices: {
      os: group('SELECT os AS k, COUNT(*) AS n FROM st_vis GROUP BY os'),
      dev: group('SELECT dev AS k, COUNT(*) AS n FROM st_vis GROUP BY dev'),
      kind: group('SELECT kind AS k, COUNT(*) AS n FROM st_vis GROUP BY kind'),
      br: group('SELECT br AS k, COUNT(*) AS n FROM st_vis GROUP BY br'),
      country: group('SELECT country AS k, COUNT(*) AS n FROM st_vis GROUP BY country'),
      active30: group('SELECT kind AS k, COUNT(*) AS n FROM st_vis WHERE last >= ? GROUP BY kind', now - 30 * 86400000)
    },
    series: days.map((d) => ({ day: d, visitors: vDay[d] || 0, views: vw[d] || 0, downloads: dl[d] || 0, installs: ins[d] || 0, push: pu[d] || 0 })),
    excluded: one('SELECT COUNT(*) AS n FROM st_excl').n,
    server: {
      pushDevices: one('SELECT COUNT(*) AS n FROM devices WHERE sub IS NOT NULL').n,
      pushDevicesActive30: one('SELECT COUNT(*) AS n FROM devices WHERE sub IS NOT NULL AND seen >= ?', now - 30 * 86400000).n,
      syncGroups: one('SELECT COUNT(*) AS n FROM groups').n,
      syncGroupsActive30: one('SELECT COUNT(*) AS n FROM groups WHERE seen >= ?', now - 30 * 86400000).n,
      pushSent: { today: sum('push', today), d30: sum('push', d30), all: sum('push') },
      pendingJobs: one('SELECT COUNT(*) AS n FROM jobs').n
    }
  };
}

export function prune(sql) {
  sql.exec('DELETE FROM st_uday WHERE day < ?', dayOf(Date.now() - 400 * 86400000));
}
