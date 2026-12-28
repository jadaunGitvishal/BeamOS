// Web player: registration state of the current connection.
//
// Only device:register may be sent until the server answers device:registered on that same
// connection, and only a real rejection may clear the display's credentials. A temporary
// refusal keeps playback and credentials, and registers again after a delay.
//
// Dependency-free UMD: Node (require) + browser (window.PlayerRegistration).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PlayerRegistration = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var REJECTED_CODES = ['invalid_token', 'device_blocked'];
  // Servers from before the codes: recognised by their message.
  var REJECTED_MESSAGES = ['Invalid device token', 'Device blocked'];
  var RETRY_MIN_MS = 5000;
  var RETRY_MAX_MS = 60000;
  var REOPEN_MS = 30000;

  // True for a real rejection. Anything unknown counts as temporary: a display that keeps
  // retrying can still recover, one that dropped its credentials needs a person on site.
  function isRejection(data) {
    if (!data) return false;
    if (data.code) return REJECTED_CODES.indexOf(data.code) >= 0;
    return REJECTED_MESSAGES.indexOf(data.error) >= 0;
  }

  // attempt: 0 for the first retry. 5s, 10s, 20s, 40s, then every 60s.
  function retryDelayMs(attempt) {
    return Math.min(RETRY_MAX_MS, RETRY_MIN_MS * Math.pow(2, Math.min(attempt, 10)));
  }

  // opts: { register: fn, reopen: fn, onRejected: fn(data), setTimer, clearTimer }
  function create(opts) {
    var setTimer = opts.setTimer || function (fn, ms) { return setTimeout(fn, ms); };
    var clearTimer = opts.clearTimer || function (t) { clearTimeout(t); };
    var open = false;
    var timer = null;
    var attempt = 0;
    var ended = false; // rejected or removed: a person has to pair it again

    function cancelRetry() {
      if (timer !== null) clearTimer(timer);
      timer = null;
    }

    return {
      // A new connection: nothing but device:register may be sent on it yet.
      connected: function () { open = false; ended = false; cancelRetry(); opts.register(); },
      registered: function () { open = true; attempt = 0; cancelRetry(); },
      // Socket.IO reconnects by itself, except when the server closed the connection (an
      // error while registering, throttling, a replaced session): reopen it after a while.
      disconnected: function (reason) {
        open = false;
        cancelRetry();
        if (reason === 'io server disconnect' && !ended) {
          timer = setTimer(function () { timer = null; opts.reopen(); }, REOPEN_MS);
        }
      },
      // The display was removed from the server, or this connection is being replaced.
      ended: function () { open = false; ended = true; cancelRetry(); },
      authError: function (data) {
        cancelRetry();
        if (isRejection(data)) {
          open = false;
          ended = true;
          attempt = 0;
          opts.onRejected(data);
          return;
        }
        timer = setTimer(function () { timer = null; opts.register(); }, retryDelayMs(attempt++));
      },
      canSend: function () { return open; },
    };
  }

  return { create: create, isRejection: isRejection, retryDelayMs: retryDelayMs };
});
