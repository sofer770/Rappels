// אימות התחברות עם Google: בודקים את החתימה של אסימון הזיהוי (ID token) מול המפתחות הציבוריים של Google.
// לא שומרים אימייל או שם. נשמר רק המזהה הקבוע של החשבון (sub), כדי לחבר את כל המכשירים של אותו אדם.

let certs = null, certsExp = 0;

function b64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function getCerts(force) {
  if (!force && certs && Date.now() < certsExp) return certs;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('certs ' + r.status);
  const j = await r.json();
  const m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  certs = j.keys || [];
  certsExp = Date.now() + (m ? Number(m[1]) * 1000 : 3600000);
  return certs;
}

// מחזיר { sub, email } או זורק שגיאה. clientIds: רשימת מזהי לקוח מותרים
export async function verifyGoogle(token, clientIds, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('bad_token');
  const head = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
  const pl = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  if (head.alg !== 'RS256') throw new Error('bad_alg');
  let keys = await getCerts(false);
  let jwk = keys.find((k) => k.kid === head.kid);
  if (!jwk) { keys = await getCerts(true); jwk = keys.find((k) => k.kid === head.kid); }
  if (!jwk) throw new Error('bad_kid');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) throw new Error('bad_sig');
  if (pl.iss !== 'accounts.google.com' && pl.iss !== 'https://accounts.google.com') throw new Error('bad_iss');
  if (!clientIds.includes(pl.aud)) throw new Error('bad_aud');
  if (!pl.exp || pl.exp * 1000 < now - 60000) throw new Error('expired');
  if (!pl.sub) throw new Error('bad_sub');
  return { sub: String(pl.sub), email: pl.email || '' };
}
