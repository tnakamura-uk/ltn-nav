// Bridge between the shared web app and the phone (Android / iPhone app only).
// Gives drive mode: background location (keeps working with the screen off or another app in front),
// spoken alerts through the phone's text-to-speech, and a notification when the app is not in front.
(function () {
  'use strict';
  var C = window.Capacitor;
  if (!C || !C.isNativePlatform || !C.isNativePlatform()) return;
  var BG = C.registerPlugin('BackgroundGeolocation');
  var TTS = C.registerPlugin('TextToSpeech');
  var LN = C.registerPlugin('LocalNotifications');
  var watcherId = null, nextId = 1;

  if (window.Logic && Logic.setDataBase) Logic.setDataBase('https://tnakamura-uk.github.io/ltn-nav/');
  try { LN.createChannel({ id: 'alerts', name: 'Restriction alerts', importance: 5, vibration: true, visibility: 1 }); } catch (e) {}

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
    notify: function (title, body) {
      LN.schedule({ notifications: [{ id: nextId++, title: title, body: body, channelId: 'alerts' }] }).catch(function () {});
    }
  };
})();
