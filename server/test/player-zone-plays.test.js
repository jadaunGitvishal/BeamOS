'use strict';

// Web player: zone proof-of-play and the playlist change check (server/lib/player-zone-plays.js,
// loaded by server/player/index.html as window.PlayerZonePlays).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTracker, playlistFingerprint } = require('../lib/player-zone-plays');

function harness() {
  const events = [];
  let n = 0;
  const t = createTracker({
    newSessionId: () => `s${++n}`,
    onStart: (p) => events.push(`start ${p.zoneId} ${p.item.filename} ${p.sessionId} @${p.startedAtMs}`),
    onEnd: (p, at, completed) =>
      events.push(`end ${p.zoneId} ${p.item.filename} ${p.sessionId} @${at}${completed ? '' : ' incomplete'}`),
  });
  return { t, events };
}
const item = (filename) => ({ content_id: filename, filename });

test('a zone item is only logged once it shows; the next item closes it as completed', () => {
  const { t, events } = harness();
  const tok = t.prepare('L', item('a.mp4'), 0);
  assert.deepEqual(events, []);
  t.showing('L', tok, 1500);
  t.showing('L', tok, 2000); // later "playing" events: ignored
  t.end('L', 9000, true);
  assert.deepEqual(events, ['start L a.mp4 s1 @1500', 'end L a.mp4 s1 @9000']);
});

test('an item that fails before it shows logs nothing', () => {
  const { t, events } = harness();
  t.prepare('L', item('bad.mp4'), 0);
  t.end('L', 1000, false);
  t.prepare('R', item('broken.png'), 0);
  t.endAll(5000, false);
  assert.deepEqual(events, []);
});

test('a play that fails partway, or is torn down, is not completed', () => {
  const { t, events } = harness();
  t.showing('L', t.prepare('L', item('a.mp4'), 0), 100);
  t.showing('R', t.prepare('R', item('img.png'), 0), 200);
  t.end('L', 4000, false);
  t.endAll(6000, false);
  assert.deepEqual(events, [
    'start L a.mp4 s1 @100',
    'start R img.png s2 @200',
    'end L a.mp4 s1 @4000 incomplete',
    'end R img.png s2 @6000 incomplete',
  ]);
});

test('zones are independent and carry their own zone id', () => {
  const { t, events } = harness();
  t.showing('L', t.prepare('L', item('a.mp4'), 0), 0);
  t.showing('R', t.prepare('R', item('b.png'), 0), 0);
  assert.equal(t.openPlay('L').zoneId, 'L');
  assert.equal(t.openPlay('R').zoneId, 'R');
  assert.equal(events.length, 2);
});

test('a late load of an item the zone has moved past is ignored', () => {
  const { t, events } = harness();
  const slow = t.prepare('L', item('slow.png'), 0);
  const next = t.prepare('L', item('b.mp4'), 10000);
  assert.equal(t.showing('L', slow, 11000), null);
  t.showing('L', next, 11200);
  assert.deepEqual(events, ['start L b.mp4 s1 @11200']);
});

test('a lone item restarts one play per period; a pending one keeps the tick alive', () => {
  const { t, events } = harness();
  t.showing('R', t.prepare('R', item('img.png'), 0), 0);
  t.restart('R', 10000);
  assert.deepEqual(events.slice(1), ['end R img.png s1 @10000', 'start R img.png s2 @10000']);
  t.prepare('X', item('slow.png'), 0);
  assert.equal(t.restart('X', 10000), null);
  assert.equal(t.active('X'), true);
  t.end('X', 11000);
  assert.equal(t.active('X'), false);
});

const base = { content_id: 'c1', filepath: 'a.mp4', filename: 'a.mp4', duration_sec: 10, muted: 0, zone_id: 'z1', schedules: [] };

test('change check: duration, mute and zone changes are detected', () => {
  const fp = playlistFingerprint([base]);
  assert.equal(playlistFingerprint([{ ...base }]), fp);
  assert.notEqual(playlistFingerprint([{ ...base, duration_sec: 15 }]), fp);
  assert.notEqual(playlistFingerprint([{ ...base, muted: 1 }]), fp);
  assert.notEqual(playlistFingerprint([{ ...base, zone_id: 'z2' }]), fp);
  assert.notEqual(playlistFingerprint([{ ...base, filepath: 'a2.mp4' }]), fp);
  assert.notEqual(playlistFingerprint([{ ...base, schedules: [{ days: [1] }] }]), fp);
});

test('change check: muted as 0/false/missing all mean unmuted', () => {
  const fp = playlistFingerprint([base]);
  assert.equal(playlistFingerprint([{ ...base, muted: false }]), fp);
  const { muted, ...noMute } = base;
  assert.equal(playlistFingerprint([noMute]), fp);
  assert.equal(playlistFingerprint([{ ...base, muted: true }]), playlistFingerprint([{ ...base, muted: 1 }]));
});

test('the player loads the module, and the server serves it', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'player', 'index.html'), 'utf8');
  assert.match(html, /<script src="\/player\/player-zone-plays\.js"><\/script>/);
  assert.match(html, /PlayerZonePlays\.createTracker/);
  assert.match(html, /PlayerZonePlays\.playlistFingerprint/);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /app\.get\("\/player\/player-zone-plays\.js"/);
});

// ---- full screen uses the same rule (one tracker key, "full") ----------------------

test('full screen: an item is logged once it shows; a failed one ends not completed', () => {
  const { t, events } = harness();
  // Item chosen (intro/loading) - nothing logged yet.
  let tok = t.prepare('full', item('a.mp4'), 0, false);
  assert.deepEqual(events, []);
  t.showing('full', tok, 1200);                 // "playing"
  t.end('full', 5000, false);                   // video error mid-play
  // Next item never loads (image error): nothing logged for it.
  tok = t.prepare('full', item('broken.png'), 8000, false);
  t.end('full', 8100, false);
  // Natural advance after a shown image: completed.
  tok = t.prepare('full', item('ok.png'), 11000, false);
  t.showing('full', tok, 11050);
  t.end('full', 21050, true);
  assert.deepEqual(events, [
    'start full a.mp4 s1 @1200',
    'end full a.mp4 s1 @5000 incomplete',
    'start full ok.png s2 @11050',
    'end full ok.png s2 @21050',
  ]);
});

test('the player wires full screen and zone errors as described', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'player', 'index.html'), 'utf8');
  // Full screen: a tracker; start on playing / image load / YouTube playing; errors end not completed.
  assert.match(html, /const fullPlays = window\.PlayerZonePlays/);
  assert.match(html, /video\.addEventListener\("playing", \(\) => fullScreenShowing\(playToken\)\)/);
  assert.match(html, /img\.onload = \(\) => fullScreenShowing\(playToken\)/);
  assert.match(html, /onPlaying: \(\) => fullScreenShowing\(playToken\)/);
  assert.equal((html.match(/fullScreenFailed\(playToken\)/g) || []).length, 3, 'video, image and YouTube errors');
  // Preemptions close the play as not completed.
  assert.match(html, /endCurrentSession\(Date\.now\(\), outgoingItem, false\)/);
  // The old start-at-choose-time call is gone.
  assert.doesNotMatch(html, /recordPlayStart\(item, currentPlaySessionId/);
  // A rotating zone moves on after a video error.
  assert.match(html, /if \(multi\) zoneTimers\[zone\.id\] = setTimeout\(advance, 3000\)/);
});
