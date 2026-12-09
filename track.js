/* תזכורות - מונה שימוש אנונימי לעמוד הסטטיסטיקה.
   נשלח רק: סוג אירוע (כניסה / הורדה / התקנה), סוג מכשיר ומערכת, דפדפן, ומזהה אקראי של המכשיר.
   לא נשלח שום תוכן של תזכורות, שם, טלפון או מיקום. */
(function (g) {
  'use strict';
  try {
    var api = (g.TZ_API || '') + '/api/hit';
    var ua = navigator.userAgent || '';
    var C = g.Capacitor;
    var native = !!(C && C.isNativePlatform && C.isNativePlatform());
    var standalone = (g.matchMedia && g.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    var kind = native ? 'android-app' : g.TZDesktop ? 'windows-app' : standalone ? 'pwa' : 'web';
    var ipad = /ipad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var os = /android/i.test(ua) ? 'android' : /iphone|ipod/i.test(ua) || ipad ? 'ios' : /windows/i.test(ua) ? 'windows' : /cros/i.test(ua) ? 'chromeos' : /mac os x|macintosh/i.test(ua) ? 'mac' : /linux/i.test(ua) ? 'linux' : 'other';
    var br = native ? 'app' : g.TZDesktop ? 'app' : /SamsungBrowser/i.test(ua) ? 'samsung' : /MiuiBrowser|XiaoMi/i.test(ua) ? 'xiaomi' : /Edg\//i.test(ua) ? 'edge' : /OPR\/|Opera/i.test(ua) ? 'opera' : /Firefox|FxiOS/i.test(ua) ? 'firefox' : /CriOS|Chrome/i.test(ua) ? 'chrome' : /Safari/i.test(ua) ? 'safari' : 'other';
    var dev = ipad || /tablet/i.test(ua) || (/android/i.test(ua) && !/mobile/i.test(ua)) ? 'tablet' : /mobi|iphone|ipod/i.test(ua) ? 'phone' : 'computer';
    var page = /\/app(\/|$)/.test(location.pathname) ? 'download' : /\/stats(\/|$)/.test(location.pathname) ? 'stats' : 'app';

    // מאיפה הגיע: קישור מתויג (?src=), האתר שממנו לחצו, או קישור ישיר (וואטסאפ, הודעה, מועדפים)
    var src = native ? 'app-android' : g.TZDesktop ? 'app-windows' : 'direct';
    try {
      var tag = (new URLSearchParams(location.search).get('src') || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30);
      var rh = document.referrer ? new URL(document.referrer).hostname.toLowerCase().replace(/^www\./, '') : '';
      if (tag) src = 'tag:' + tag;
      else if (rh && rh !== location.hostname.toLowerCase().replace(/^www\./, '') && /^[a-z0-9.-]{1,80}$/.test(rh)) src = 'ref:' + rh;
    } catch (e) {}

    var vid = null;
    try {
      vid = localStorage.getItem('tz-vid');
      if (!vid) {
        var a = new Uint8Array(12); crypto.getRandomValues(a);
        vid = 'v' + Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
        localStorage.setItem('tz-vid', vid);
      }
    } catch (e) { vid = null; }

    function excluded() { try { return !!localStorage.getItem('tz-notrack'); } catch (e) { return false; } }
    function send(ev, x) {
      if (excluded() && ev !== 'optout') return;
      try {
        var body = JSON.stringify({ ev: ev, page: page, kind: kind, os: os, br: br, dev: dev, x: x || '', vid: vid, src: src });
        // text/plain כדי שהבקשה תצא בלי בדיקה מקדימה (preflight) גם לשרת בכתובת אחרת
        var blob = new Blob([body], { type: 'text/plain' });
        if (!(navigator.sendBeacon && navigator.sendBeacon(api, blob))) {
          fetch(api, { method: 'POST', body: body, keepalive: true, mode: 'no-cors', headers: { 'Content-Type': 'text/plain' } }).catch(function () {});
        }
      } catch (e) {}
    }
    function once(key, ev, x) {
      try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1'); } catch (e) { return; }
      send(ev, x);
    }

    // מכשיר של בעל האפליקציה: לא נספר בסטטיסטיקה (מסמנים בהגדרות > מתקדם, או בעמוד הסטטיסטיקה)
    g.TZTrack = {
      excluded: excluded,
      // src: 'g' = נקבע אוטומטית כי המכשיר מחובר בסנכרון למכשירי המנהל
      setExcluded: function (on, src) {
        try { if (on) localStorage.setItem('tz-notrack', src || '1'); else localStorage.removeItem('tz-notrack'); } catch (e) {}
        send(on ? 'optout' : 'optin');
      },
      source: function () { try { return localStorage.getItem('tz-notrack'); } catch (e) { return null; } }
    };
    if (page === 'stats') return; // עמוד הסטטיסטיקה עצמו לא נספר
    send('visit');
    // התקנה: פעם אחת לכל מכשיר ולכל סוג (אפליקציית אנדרואיד, תוכנת Windows, אפליקציה מהדפדפן)
    if (kind !== 'web') once('tz-inst-' + kind, 'install', kind);
    g.addEventListener('appinstalled', function () { once('tz-inst-pwa', 'install', 'pwa'); });
    // לחיצה על כפתור הורדה בעמוד ההורדה
    document.addEventListener('click', function (e) {
      var el = e.target && e.target.closest && e.target.closest('a.dl');
      if (!el) return;
      var h = el.getAttribute('href') || '';
      send('download', /\.apk$/i.test(h) ? 'android' : /\.exe$/i.test(h) ? 'windows' : 'ios');
    }, true);
  } catch (e) {}
})(self);
