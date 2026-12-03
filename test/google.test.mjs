// בדיקת אימות אסימון Google (עם מפתח מקומי במקום המפתחות של Google)
import assert from 'node:assert/strict';
import { verifyGoogle } from '../worker/google.js';
const { subtle } = globalThis.crypto;
const kp = await subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await subtle.exportKey('jwk', kp.publicKey)), kid: 'k1' };
globalThis.fetch = async () => new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'cache-control': 'max-age=100' } });
const b64 = (b) => Buffer.from(b).toString('base64url');
async function tok(pl, kid = 'k1') {
  const h = b64(JSON.stringify({ alg: 'RS256', kid })), p = b64(JSON.stringify(pl));
  const sig = await subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(h + '.' + p));
  return h + '.' + p + '.' + b64(new Uint8Array(sig));
}
const good = { iss: 'https://accounts.google.com', aud: 'cid', sub: '123', email: 'a@b.c', exp: Math.floor(Date.now() / 1000) + 600 };
assert.deepEqual(await verifyGoogle(await tok(good), ['cid']), { sub: '123', email: 'a@b.c' });
await assert.rejects(verifyGoogle(await tok({ ...good, aud: 'other' }), ['cid']), /bad_aud/);
await assert.rejects(verifyGoogle(await tok({ ...good, exp: 1 }), ['cid']), /expired/);
await assert.rejects(verifyGoogle(await tok({ ...good, iss: 'evil' }), ['cid']), /bad_iss/);
const t = await tok(good); const parts = t.split('.');
await assert.rejects(verifyGoogle(parts[0] + '.' + b64(JSON.stringify({ ...good, sub: '999' })) + '.' + parts[2], ['cid']), /bad_sig/);
console.log('google: ok');
