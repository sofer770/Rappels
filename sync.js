/* תזכורות - סנכרון בין מכשירים (מחשב, טלפון).
   מכשירים מתחברים בקוד של 6 ספרות. כל שינוי נשלח לשרת ומגיע לשאר המכשירים תוך כמה שניות.
   מי שלא מחבר מכשירים - הכל נשאר רק אצלו, כמו קודם. */
(function (g) {
  'use strict';
  var Store = g.Store;
  if (!Store) return;
  var running = null, again = false, timer = null, last = { at: 0, error: null };

  function post(op, body) {
    return fetch(Store.api(/^auth\//.test(op) ? op : 'group/' + op), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.error || ('http ' + r.status)); e.code = j.error; throw e; } return j; }); });
  }
  function group() { return Store.meta('group'); }
  function setGroup(gr) { return Store.setMeta('group', gr); }

  // שולח שינויים מקומיים ומקבל שינויים מהמכשירים האחרים
  async function run() {
    if (running) { again = true; return running; }
    running = (async function () {
      var gr = await group();
      if (!gr || !gr.gid) return { off: true };
      try {
        var t0 = Date.now(), since = gr.pushedAt || 0;
        var list = await Store.all(), tombs = (await Store.meta('tombs')) || [];
        var items = list.filter(function (r) { return (r.updated || 1) > since; }).map(function (r) { return { id: r.id, data: r, updated: r.updated || 1 }; })
          .concat(tombs.filter(function (x) { return x.updated > since; }).map(function (x) { return { id: x.id, deleted: true, updated: x.updated }; }));
        // שולחים במנות קטנות (תמונות יכולות להיות גדולות)
        var batch = [], size = 0;
        for (var i = 0; i <= items.length; i++) {
          var it = items[i], len = it ? JSON.stringify(it).length : 0;
          if (batch.length && (!it || size + len > 300000 || batch.length >= 200)) { await post('push', { gid: gr.gid, key: gr.key, items: batch }); batch = []; size = 0; }
          if (it) { batch.push(it); size += len; }
        }
        gr.pushedAt = t0;
        var changed = false, more = true;
        while (more) {
          var res = await post('pull', { gid: gr.gid, key: gr.key, since: gr.seq || 0 });
          for (var k = 0; k < res.items.length; k++) {
            var x = res.items[k], local = await Store.get(x.id);
            if (x.deleted) { if (local && (local.updated || 0) <= x.updated) { await Store.delRaw(x.id); changed = true; } }
            else if (x.data && (!local || (local.updated || 0) < x.updated)) { x.data.updated = x.updated; await Store.putRaw(x.data); changed = true; }
          }
          gr.seq = res.seq; more = res.more;
          if (typeof res.notrack === 'boolean') applyNoTrack(res.notrack);
        }
        gr.lastSync = Date.now();
        await setGroup(gr);
        last = { at: gr.lastSync, error: null };
        if (changed) g.dispatchEvent(new CustomEvent('tz:remote-changed'));
        return { ok: true, changed: changed };
      } catch (e) {
        last.error = e.code || e.message;
        if (e.code === 'forbidden') { await setGroup(null); g.dispatchEvent(new CustomEvent('tz:sync-off')); }
        return { error: last.error };
      }
    })();
    var out = await running; running = null;
    if (again) { again = false; return run(); }
    return out;
  }
  function soon() { clearTimeout(timer); timer = setTimeout(run, 1500); }

  // כל שינוי מקומי יוצא לשאר המכשירים
  ['put', 'putMany', 'del'].forEach(function (m) {
    var orig = Store[m];
    Store[m] = function () { return orig.apply(Store, arguments).then(function (x) { soon(); return x; }); };
  });

  // מכשירים שמחוברים בסנכרון למכשירי המנהל לא נספרים בסטטיסטיקה
  function applyNoTrack(on) {
    var T = g.TZTrack; if (!T) return;
    if (on && !T.excluded()) T.setExcluded(true, 'g');
    else if (!on && T.source() === 'g') T.setExcluded(false);
  }
  async function setNoTrack(on) {
    var gr = await group();
    if (!gr || !gr.gid) return false;
    await post('notrack', { gid: gr.gid, key: gr.key, on: !!on });
    return true;
  }

  async function create() {
    var gr = await group();
    if (!gr || !gr.gid) gr = { gid: Store.rid(22), key: Store.rid(32), seq: 0, pushedAt: 0 };
    var r = await post('create', { gid: gr.gid, key: gr.key });
    await setGroup(gr);
    run();
    return r.code;
  }
  async function join(code) {
    var r = await post('join', { code: String(code || '').replace(/\D/g, '') });
    // אחרי חיבור: מקבלים את כל התזכורות מהקבוצה, ושולחים אליה את כל מה שיש במכשיר הזה
    await setGroup({ gid: r.gid, key: r.key, seq: 0, pushedAt: 0 });
    return run();
  }
  async function leave() { await setGroup(null); await Store.setMeta('link', null); }
  async function state() { var gr = await group(); return { on: !!(gr && gr.gid), lastSync: gr && gr.lastSync, error: last.error, email: gr && gr.email || '' }; }

  // ---------- התחברות עם Google: לחיצה אחת בכל מכשיר, ומאז הכל מסונכרן לתמיד ----------
  // השרת מחזיר את קבוצת הסנכרון של החשבון. אם המכשיר היה בקבוצה אחרת, כל התזכורות שלו נשלחות לקבוצה של החשבון (מיזוג, שום דבר לא נמחק).
  async function adopt(r) {
    var gr = await group();
    if (gr && gr.gid === r.gid) { gr.email = r.email || gr.email || ''; await setGroup(gr); }
    else await setGroup({ gid: r.gid, key: r.key, seq: 0, pushedAt: 0, email: r.email || '' });
    g.dispatchEvent(new CustomEvent('tz:sync-on', { detail: { email: r.email || '' } }));
    return run();
  }
  async function google(cred) {
    var gr = await group();
    var r = await post('auth/google', { cred: cred, gid: gr && gr.gid, key: gr && gr.key });
    return adopt(r);
  }
  // בתוכנת המחשב ובאפליקציית האנדרואיד: ההתחברות נעשית בדפדפן הרגיל, והמכשיר אוסף את התוצאה לבד
  var LINK_PAGE = 'https://tz.el-habriut.co.il/link.html';
  async function linkStart() {
    var n = Store.rid(32);
    await Store.setMeta('link', { n: n, exp: Date.now() + 15 * 60000 });
    poll();
    return LINK_PAGE + '?n=' + encodeURIComponent(n);
  }
  var polling = null;
  async function claim() {
    var l = await Store.meta('link');
    if (!l || !l.n) return { off: true };
    if (l.exp < Date.now()) { await Store.setMeta('link', null); return { expired: true }; }
    var gr = await group();
    var r = await post('auth/claim', { nonce: l.n, gid: gr && gr.gid, key: gr && gr.key });
    if (r.pending) return { pending: true };
    await Store.setMeta('link', null);
    await adopt(r);
    return { ok: true, email: r.email };
  }
  function poll() {
    if (polling) return;
    polling = setInterval(function () {
      if (document.visibilityState !== 'visible' && !g.TZDesktop) return;
      claim().then(function (r) { if (!r.pending) { clearInterval(polling); polling = null; } }).catch(function () {});
    }, 3000);
  }
  Store.meta('link').then(function (l) { if (l && l.n) poll(); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && polling) claim().catch(function () {}); });

  setInterval(function () { if (document.visibilityState === 'visible') run(); }, 30000);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') run(); });
  setTimeout(run, 1200);

  g.TZSync = { google: google, linkStart: linkStart, claim: claim, run: run, create: create, join: join, leave: leave, state: state, setNoTrack: setNoTrack };
})(window);
