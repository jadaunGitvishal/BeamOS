// Web player proof-of-play for multi-zone layouts, and the playlist change check.
//
// Zone plays mirror the Android ZonePlayTracker: at most one open play per zone. A play is
// prepared when its item is put in the zone and only logged once the item is really on
// screen (showing(): the video is playing, the image has loaded). An item that fails before
// it shows logs nothing. Each end says whether the play completed: false for a failure or an
// interruption (the zones are torn down or re-rendered).
//
// Pure + dependency-free so it is unit-testable without a DOM.
// Dependency-free UMD: Node (require) + browser/Tizen (window.PlayerZonePlays).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PlayerZonePlays = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // opts = { onStart(play), onEnd(play, endedAtMs, completed), newSessionId() }
  // play = { zoneId, item, sessionId, startedAtMs }
  function createTracker(opts) {
    var o = opts || {};
    var open = {};
    var pending = {};
    var seq = 0;

    function end(zoneId, nowMs, completed) {
      delete pending[zoneId];
      var p = open[zoneId];
      if (!p) return;
      delete open[zoneId];
      if (o.onEnd) o.onEnd(p, nowMs, completed !== false);
    }

    // A new item is about to show in the zone: close the zone's play (completed as
    // prevCompleted) and hold the new one until showing(zoneId, token).
    function prepare(zoneId, item, nowMs, prevCompleted) {
      end(zoneId, nowMs, prevCompleted);
      var token = ++seq;
      pending[zoneId] = { token: token, item: item };
      return token;
    }

    // The prepared item is on screen: log its start. Ignored when the zone has moved on
    // since (a late load) or the play was already logged.
    function showing(zoneId, token, nowMs) {
      var p = pending[zoneId];
      if (!p || p.token !== token) return null;
      delete pending[zoneId];
      var play = { zoneId: zoneId, item: p.item, sessionId: o.newSessionId(), startedAtMs: nowMs };
      open[zoneId] = play;
      if (o.onStart) o.onStart(play);
      return play;
    }

    // Close (completed) and reopen the zone's play for the same item: a lone item's
    // next period, or a lone video's loop.
    function restart(zoneId, nowMs) {
      var p = open[zoneId];
      if (!p) return null;
      return showing(zoneId, prepare(zoneId, p.item, nowMs, true), nowMs);
    }

    function endAll(nowMs, completed) {
      var ids = Object.keys(open).concat(Object.keys(pending));
      for (var i = 0; i < ids.length; i++) end(ids[i], nowMs, completed);
    }

    function active(zoneId) {
      return !!(open[zoneId] || pending[zoneId]);
    }

    function openPlay(zoneId) {
      return open[zoneId] || null;
    }

    return { prepare: prepare, showing: showing, restart: restart, end: end, endAll: endAll, active: active, openPlay: openPlay };
  }

  // The playlist change check: a playlist-update whose fingerprint equals the current one is
  // "unchanged" and leaves playback alone. Duration, mute and zone are part of it, so a
  // change to any of them is applied.
  function playlistFingerprint(items) {
    return (items || [])
      .map(function (a) {
        return [
          a.content_id || '',
          a.widget_id || '',
          a.remote_url || '',
          a.filepath || '',
          a.filename || '',
          JSON.stringify(a.schedules || []),
          a.duration_sec == null ? '' : String(a.duration_sec),
          a.muted ? '1' : '0',
          a.zone_id || '',
        ].join('|');
      })
      .join(',');
  }

  return { createTracker: createTracker, playlistFingerprint: playlistFingerprint };
});
