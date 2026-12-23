// Bridge between the shared web app and the phone (Android / iPhone app only).
// Gives drive mode: background location (keeps working with the screen off or another app in front),
// spoken alerts through the phone's text-to-speech, and a notification when the app is not in front.
(function () {
  'use strict';
  var C = window.Capacitor;
  window.__nativeState = !C ? 'no Capacitor' : (!C.isNativePlatform ? 'no isNativePlatform' : (C.isNativePlatform() ? 'starting' : 'not native: ' + (C.getPlatform ? C.getPlatform() : '?')));
  if (!C || !C.isNativePlatform || !C.isNativePlatform()) return;
  try {
  // The page does not load the @capacitor/core package, so window.Capacitor (from the app's native bridge) has
  // no registerPlugin(). Talk to the phone's plugins directly through the bridge instead.
  var registerPlugin = typeof C.registerPlugin === 'function' ? function (n) { return C.registerPlugin(n); } : function (name) {
    return new Proxy({}, {
      get: function (_, method) {
        if (method === 'then') return undefined;
        if (method === 'addWatcher') return function (opts, cb) { return Promise.resolve(C.nativeCallback(name, method, opts || {}, cb)); };
        return function (opts) { return C.nativePromise(name, method, opts || {}); };
      }
    });
  };
  var BG = registerPlugin('BackgroundGeolocation');
  var TTS = registerPlugin('TextToSpeech');
  var LN = registerPlugin('LocalNotifications');
  var APP = registerPlugin('App');
  var watcherId = null, nextId = 1;

  if (window.Logic && Logic.setDataBase) Logic.setDataBase('https://tnakamura-uk.github.io/ltn-nav/');
  try { LN.createChannel({ id: 'alerts', name: 'Restriction alerts', importance: 5, vibration: true, visibility: 1 }); } catch (e) {}

  // ---------- update check: is there a newer build on the GitHub releases page? ----------
  var BUILD = window.APP_BUILD || 0;
  var RELEASES = 'https://github.com/tnakamura-uk/ltn-nav/releases/latest';
  var UPD = {
    ja: { msg: '新しい版があります（ビルド {n}）。', btn: 'ダウンロード', later: 'あとで', hint: 'ダウンロードしたファイルを開くと上書きインストールされます。設定はそのまま残ります。' },
    en: { msg: 'A new version is available (build {n}).', btn: 'Download', later: 'Later', hint: 'Open the downloaded file to install it over this one. Your settings are kept.' }
  };
  function checkForUpdate() {
    if (!BUILD) return;
    var last = 0;
    try { last = +localStorage.getItem('updCheckedAt') || 0; } catch (e) {}
    if (Date.now() - last < 6 * 3600 * 1000) return;   // at most every 6 hours
    fetch('https://api.github.com/repos/tnakamura-uk/ltn-nav/releases/latest', { headers: { Accept: 'application/vnd.github+json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        try { localStorage.setItem('updCheckedAt', String(Date.now())); } catch (e) {}
        var m = j && /^android-(\d+)$/.exec(j.tag_name || '');
        if (!m || +m[1] <= BUILD) return;
        var skipped = 0; try { skipped = +localStorage.getItem('updSkipped') || 0; } catch (e) {}
        if (skipped === +m[1]) return;
        showUpdate(+m[1]);
      }).catch(function () {});
  }
  function showUpdate(n) {
    var t = UPD[(document.documentElement.lang || 'en').indexOf('ja') === 0 ? 'ja' : 'en'];
    var box = document.createElement('div');
    box.setAttribute('role', 'status');
    box.style.cssText = 'background:#fff7e6;border:1px solid #f0c36d;border-radius:12px;padding:12px;margin:0 0 12px;font-size:14px;line-height:1.5';
    box.innerHTML = '<b></b><div style="font-size:12px;color:#5d6b7a;margin-top:2px"></div>' +
      '<div style="display:flex;gap:8px;margin-top:8px"><a style="flex:1;text-align:center;background:#0b7a4b;color:#fff;border-radius:10px;padding:10px;text-decoration:none;font-weight:600"></a>' +
      '<button type="button" style="flex:0 0 auto;border:1px solid #d9dfe6;background:#fff;border-radius:10px;padding:10px 14px;font-size:14px"></button></div>';
    box.querySelector('b').textContent = t.msg.replace('{n}', n);
    box.querySelector('div').textContent = t.hint;
    var a = box.querySelector('a'); a.textContent = t.btn; a.href = RELEASES + '/download/restriction-navi.apk'; a.target = '_blank'; a.rel = 'noopener';
    var later = box.querySelector('button'); later.textContent = t.later;
    later.onclick = function () { try { localStorage.setItem('updSkipped', String(n)); } catch (e) {} box.remove(); };
    var main = document.querySelector('main');
    if (main) main.insertBefore(box, main.firstChild);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(checkForUpdate, 1500); });
  else setTimeout(checkForUpdate, 1500);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) checkForUpdate(); });

  window.NativeBridge = {
    isNative: true,
    start: async function (onPosition, text) {
      if (watcherId) return;
      try { var p = await LN.checkPermissions(); if (p.display !== 'granted') await LN.requestPermissions(); } catch (e) {}
      try {
        watcherId = await BG.addWatcher({
          backgroundTitle: text.title, backgroundMessage: text.message,
          requestPermissions: true, stale: false, distanceFilter: 10
        }, function (loc, err) {
          if (err) { if (err.code === 'NOT_AUTHORIZED') BG.openSettings(); return; }
          if (!loc) return;
          onPosition({ coords: { latitude: loc.latitude, longitude: loc.longitude, accuracy: loc.accuracy, heading: loc.bearing, speed: loc.speed } });
        });
      } catch (e) { console.error(e); }
    },
    stop: async function () {
      if (!watcherId) return;
      try { await BG.removeWatcher({ id: watcherId }); } catch (e) {}
      watcherId = null;
    },
    speak: function (text, lang) {
      TTS.speak({ text: text, lang: lang, rate: 1.0, category: 'playback' }).catch(function () {});
    },
    exit: async function () {
      await window.NativeBridge.stop();
      try { await TTS.stop(); } catch (e) {}
      try { await APP.exitApp(); } catch (e) {}
    },
    notify: function (title, body) {
      LN.schedule({ notifications: [{ id: nextId++, title: title, body: body, channelId: 'alerts' }] }).catch(function () {});
    }
  };
  window.__nativeState = 'ok';
  } catch (e) { window.__nativeState = 'error: ' + (e && e.message); }
})();
