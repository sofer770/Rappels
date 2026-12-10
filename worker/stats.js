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
  // מקור ההגעה (נקבע בכניסה הראשונה) ויום הכניסה הראשונה
  try { sql.exec('ALTER TABLE st_vis ADD COLUMN src TEXT'); } catch (e) {}
  try { sql.exec('ALTER TABLE st_vis ADD COLUMN fday TEXT'); } catch (e) {}
  // יום ההתקנה הראשונה של המכשיר, כדי שההתקנות לפי יום יספרו מכשירים (כמו הסה"כ) ולא אירועים
  try { sql.exec('ALTER TABLE st_vis ADD COLUMN iday TEXT'); } catch (e) {}
  // פתיחות של כל מכשיר בכל יום, כדי שאפשר יהיה להוריד אותן כשמכשיר מסומן "לא לספור"
  try { sql.exec('ALTER TABLE st_uday ADD COLUMN opens INTEGER DEFAULT 0'); } catch (e) {}
  try { sql.exec('ALTER TABLE st_uday ADD COLUMN icon INTEGER DEFAULT 0'); } catch (e) {}
  for (const r of sql.exec('SELECT vid, first FROM st_vis WHERE fday IS NULL').toArray()) {
    sql.exec('UPDATE st_vis SET fday = ? WHERE vid = ?', dayOf(r.first), r.vid);
  }
  // מכשירים שהותקנו לפני שנשמר יום ההתקנה: היום הקרוב ביותר שידוע הוא יום הכניסה הראשונה
  sql.exec(`UPDATE st_vis SET iday = fday WHERE iday IS NULL AND installed IS NOT NULL AND installed <> ''`);
}

// מקור: direct / app-android / app-windows / ref:<אתר> / tag:<תווית מקישור ?src=>
const SRC_RE = /^(direct|app-android|app-windows|ref:[a-z0-9.-]{1,80}|tag:[a-z0-9_-]{1,30})$/;

// איפוס הספירה (כניסות, הורדות, התקנות). המכשירים שסומנו "לא לספור" נשארים מסומנים.
export function resetStats(sql) {
  sql.exec(`DELETE FROM st_count WHERE ev <> 'push'`);
  sql.exec('DELETE FROM st_vis');
  sql.exec('DELETE FROM st_uday');
}

export function bump(sql, ev, os = '', kind = '', x = '', n = 1, t = Date.now()) {
  bumpDay(sql, dayOf(t), ev, os, kind, x, n);
}
function bumpDay(sql, day, ev, os, kind, x, n) {
  sql.exec(`INSERT INTO st_count (day, ev, os, kind, x, n) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (day, ev, os, kind, x) DO UPDATE SET n = n + excluded.n`, day, ev, os, kind, x, n);
}

export function hit(sql, b, country) {
  const ev = b && b.ev;
  if (!EV.has(ev)) return false;
  const os = pick(OS, b.os, 'other'), kind = pick(KIND, b.kind, 'web'), br = pick(BR, b.br, 'other'), dev = pick(DEV, b.dev, 'computer');
  const x = ev === 'visit' ? pick(PAGE, b.page, 'app') : pick(X, b.x, '');
  const cc = /^[A-Z]{2}$/.test(country || '') ? country : '';
  const now = Date.now(), day = dayOf(now);
  const vid = VID_RE.test(b.vid || '') ? b.vid : null;
  const src = SRC_RE.test(b.src || '') ? b.src : '';
  if (ev === 'optout' || ev === 'optin') {
    if (!vid) return false;
    if (ev === 'optin') { sql.exec('DELETE FROM st_excl WHERE vid = ?', vid); return true; }
    sql.exec('INSERT OR REPLACE INTO st_excl (vid, at) VALUES (?, ?)', vid, now);
    // מורידים מהספירה היומית את הפתיחות שהמכשיר הזה כבר נספר בהן
    for (const u of sql.exec('SELECT day, opens, icon FROM st_uday WHERE vid = ?', vid).toArray()) {
      const icon = u.icon || 0, web = (u.opens || 0) - icon;
      if (web > 0) bumpDay(sql, u.day, 'visit', '', 'web', 'excl', -web);
      if (icon > 0) bumpDay(sql, u.day, 'visit', '', 'pwa', 'excl', -icon);
    }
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
      sql.exec('UPDATE st_vis SET installed = ?, iday = COALESCE(iday, ?) WHERE vid = ?', have.join(','), day, vid);
    }
    if (!cur.length) {
      sql.exec('INSERT INTO st_vis (vid, first, last, os, kind, br, dev, country, installed, src, fday, iday) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        vid, now, now, os, kind, br, dev, cc, ev === 'install' ? x : '', src, day, ev === 'install' ? day : null);
    } else {
      sql.exec('UPDATE st_vis SET last = ?, os = ?, kind = ?, br = ?, dev = ?, country = CASE WHEN ? = \'\' THEN country ELSE ? END WHERE vid = ?',
        now, os, kind, br, dev, cc, cc, vid);
    }
    sql.exec('INSERT OR IGNORE INTO st_uday (day, vid) VALUES (?, ?)', day, vid);
    if (ev === 'visit') sql.exec('UPDATE st_uday SET opens = COALESCE(opens, 0) + 1, icon = COALESCE(icon, 0) + ? WHERE day = ? AND vid = ?', kind !== 'web' ? 1 : 0, day, vid);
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
  const d30 = back(29);
  const one = (q, ...a) => sql.exec(q, ...a).one();
  const all = (q, ...a) => sql.exec(q, ...a).toArray();
  const group = (q, ...a) => Object.fromEntries(all(q, ...a).map((r) => [r.k || '', r.n]));
  const sum = (ev, from) => one(`SELECT COALESCE(SUM(n), 0) AS n FROM st_count WHERE ev = ? AND day >= ?`, ev, from || '0000').n;
  // נרשמו = חשבונות Google, בלי החשבון של המנהל
  const ACC = `FROM accounts a LEFT JOIN groups g ON g.gid = a.gid WHERE COALESCE(g.notrack, 0) = 0`;

  const first = one('SELECT MIN(day) AS d FROM st_count').d;
  const vDay = group('SELECT day AS k, COUNT(*) AS n FROM st_uday WHERE day >= ? GROUP BY day', d30);
  const nDay = group('SELECT fday AS k, COUNT(*) AS n FROM st_vis WHERE fday >= ? GROUP BY fday', d30);
  const oDay = group(`SELECT day AS k, SUM(n) AS n FROM st_count WHERE ev = 'visit' AND day >= ? GROUP BY day`, d30);
  const iconDay = group(`SELECT day AS k, SUM(n) AS n FROM st_count WHERE ev = 'visit' AND kind <> 'web' AND day >= ? GROUP BY day`, d30);
  // התקנות = מכשירים (כל מכשיר נספר פעם אחת, ביום ההתקנה הראשונה), בדיוק כמו הכרטיס של הסה"כ
  const insDay = group(`SELECT iday AS k, COUNT(*) AS n FROM st_vis WHERE iday >= ? AND installed IS NOT NULL AND installed <> '' GROUP BY iday`, d30);
  const accRows = all(`SELECT a.created AS t ${ACC} AND a.created >= ?`, now - 31 * 86400000);
  const regDay = {};
  for (const r of accRows) { const d = dayOf(r.t); regDay[d] = (regDay[d] || 0) + 1; }

  const days = [];
  for (let i = 0; i < 30; i++) {
    const d = back(i);
    const row = { day: d, visitors: vDay[d] || 0, fresh: nDay[d] || 0, opens: oDay[d] || 0, icon: iconDay[d] || 0, installs: insDay[d] || 0, registered: regDay[d] || 0 };
    if (d === today || row.visitors || row.opens || row.installs || row.registered) days.push(row);
  }

  const sources = all(`SELECT COALESCE(NULLIF(src, ''), '?') AS k, COUNT(*) AS n,
      SUM(CASE WHEN fday = ? THEN 1 ELSE 0 END) AS today, SUM(CASE WHEN fday >= ? THEN 1 ELSE 0 END) AS d30
    FROM st_vis GROUP BY k ORDER BY n DESC`, today, d30);

  return {
    now, today, since: first,
    totals: {
      visitors: one('SELECT COUNT(*) AS n FROM st_vis').n,
      installs: one(`SELECT COUNT(*) AS n FROM st_vis WHERE installed IS NOT NULL AND installed <> ''`).n,
      registered: one(`SELECT COUNT(*) AS n ${ACC}`).n,
      opens: sum('visit')
    },
    todayRow: {
      visitors: one('SELECT COUNT(*) AS n FROM st_uday WHERE day = ?', today).n,
      fresh: nDay[today] || 0,
      installs: insDay[today] || 0,
      opens: sum('visit', today)
    },
    sources: sources.map((r) => ({ src: r.k, all: r.n, today: r.today, d30: r.d30 })),
    days,
    excluded: one('SELECT COUNT(*) AS n FROM st_excl').n
  };
}

export function prune(sql) {
  sql.exec('DELETE FROM st_uday WHERE day < ?', dayOf(Date.now() - 400 * 86400000));
}
