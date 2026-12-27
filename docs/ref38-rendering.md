# Ref 38: 4K rendering on Android

**Status: Developed, not tested on hardware.** No real 4K device has run this code. It
has been built and unit-tested only. Nothing here may be described as 4K or frame-rate
performance until the runs in [ref38-hardware-test-plan.md](ref38-hardware-test-plan.md)
have passed on real hardware.

Measurement (what the counters and logs mean) is described in
[ref38-playback-measurement.md](ref38-playback-measurement.md).

## render_mode

Every screen has a `render_mode`:

| Value | What it does |
|---|---|
| `legacy` (default) | Today's rendering, unchanged: TextureView for every video, no display mode requests, no decoder checks, today's screenshots. |
| `auto` | The new path described below. Only when someone switches it on for that screen. |

A missing or unknown value is `legacy`. The app reads the mode when the player screen
starts. When the dashboard changes it, the app stores the new value and restarts the
player screen once to apply it (a few seconds of black). Older servers don't send
`render_mode`, so their screens stay on whatever is stored, which is `legacy` unless set.

The app also switches itself from SurfaceView to TextureView for the rest of the session
after 3 decoder errors on a SurfaceView (Media3 codes 4001/4003) or 3 failed screenshot
copies, without a successful start in between. It logs this and sends a `render_fallback`
device event. File, format and network errors don't count.

## What auto does

### Where video is drawn

| Case | View |
|---|---|
| Full screen, landscape, Android 7+ | SurfaceView |
| Landscape-flipped (180°), portrait, portrait-flipped | TextureView (the stage is rotated in software, which a SurfaceView can't follow) |
| Video wall | TextureView (the stage is enlarged and shifted) |
| Zones, no two zones overlapping, landscape, Android 7+ | SurfaceView for the largest zone with video; TextureView for all the others |
| Zones that overlap | TextureView for all zones |
| Android 5 and 6 | TextureView always |
| PiP, intro screen, YouTube, widgets | Don't change the choice (they are ordinary views drawn above, or the player is hidden) |

On many TV boxes the app's UI is drawn at 1080p while the panel runs at 2160p. A
TextureView puts the video into that UI layer, so 4K video is shown at 1080p. A
SurfaceView goes to its own hardware layer at the panel's resolution. That is the reason
for the switch, and the reason it needs a real device to confirm.

### Display mode (Android 6+)

One target per playlist, from the stored videos' frame rates, weighted by play time:

| Video frame rate | Display refresh |
|---|---|
| 23.976 / 24 | 24 Hz if the display offers it, else 60 Hz |
| 25 / 50 | 50 Hz (no change if the display has no 50 Hz mode) |
| 29.97 / 59.94 | 59.94 Hz if offered, else 60 Hz |
| 30 / 60 | 60 Hz |

When the playlist has 4K video and the display offers 2160p at that rate, the app asks
for 2160p. Otherwise it keeps the current resolution. The request goes through the
window's preferred display mode. It is made only when the playlist needs a different
mode, and at most once every 10 minutes (persisted across app restarts). A switch blanks
HDMI for a moment. Some boxes ignore the request, and some Android 12+ TVs have a user
setting that blocks it.

Since Ref 38 the player screen handles `smallestScreenSize|screenLayout|density`
configuration changes itself. In auto it re-applies the stage (orientation or wall) and
rebuilds the zones in place, so a 2160p switch doesn't restart playback. In legacy it
restarts the screen exactly as Android did before.

### Videos the device can't decode

Before a stored video plays, the app reads its codec, size and frame rate from the file
and compares them with the device's decoders:

| Situation | Action |
|---|---|
| A hardware decoder supports the size and frame rate | Play |
| A hardware decoder supports the size, not the frame rate | Play on hardware and log a warning (device ratings are often too low) |
| Above 1080p and only a software decoder supports it | Skip |
| No decoder supports the size | Skip |
| Not stored yet (streamed), not probed yet, codec outside H.264/H.265/VP9/AV1, decoder scan not finished | Play (nothing to judge by) |

"Unknown" hardware status (Android 9 and older, decoders not recognised by name) counts
as hardware. A skipped video is never started, so it is never logged as played. The app
sends one `content_unsupported` device event per content item per day with the reason
(retried later if the device was offline).

A stored video's format is read (MediaExtractor) on a background thread only, never on
the main thread. Until it has been read, the video plays and is judged from its next
play. Results are kept in a cache of at most 256 files, keyed by the file's path, size and
the server filepath it was stored from (not its modified time, which the content cache
updates on every use).

Zones also respect the decoder's capacity. Each zone counts its own heaviest video
(width × height × frame rate; frame rate unknown = 30), and the loads are added up per
codec, largest zone first. The capacity is what the hardware decoder covers: its
performance points (Android 10+), otherwise its declared size and rate limits. A zone
skips its video items only when adding it puts the total clearly over the capacity
(more than 1.25 times), or when there are more video zones than decoder instances
(Android 6+). The largest video zone always keeps its video. A zone whose video is not
probed yet, or whose size or the capacity is unknown, plays. A skipped zone's images and
widgets keep rotating. When background probes finish, the zone plan is made again, at most once per playlist or layout update;
zones whose plan didn't change keep playing.

### When nothing can play

- Full screen: "The scheduled content can't play on this display", re-checked every
  60 seconds.
- A zone: "This content can't play on this display" in the zone, re-checked every 60
  seconds.

Never a black screen and never a fast loop.

### Screenshots

Remote-view screenshots in auto never build a full-size bitmap: everything is drawn at
the size that is sent (at most 960 px wide). TextureView frames come from
`getBitmap(small bitmap)`, SurfaceView frames from `PixelCopy` (Android 7+) on a
background thread. The overlays above the video (intro, status, PiP, stats) are drawn
again on top, so they appear in the screenshot. If a SurfaceView copy fails it is tried
once more; then the last good frame of that video (under 30 s old, labelled with its age)
is used; then a labelled card ("Video playing", the item, "frame not capturable"). A
screenshot never shows a black video area.

The system-wide capture (MediaProjection), when permission has been granted, is used
first as before and is unchanged.

## Legacy is unchanged: what proves it

- `RenderModelTest`: every unknown or missing value parses as legacy; the policy returns
  TextureView in legacy for every Android version, screen and zone layout; the legacy
  layouts (`activity_main.xml`, `zone_player.xml`) still say `texture_view`, and the
  SurfaceView layouts are separate files.
- In the code, every new behaviour is behind `RenderSettings.auto`:
  - the SurfaceView player is only inflated in auto;
  - the decoder check is only passed to the playlist in auto (`null` in legacy, which
    keeps the old schedule-only selection);
  - zones only plan render targets, check decoders and pick the SurfaceView layout in
    auto;
  - screenshots use the new capture only in auto;
  - display mode requests only happen in auto.

### What still differs in legacy

- The manifest now declares `smallestScreenSize|screenLayout|density` as handled. In
  legacy the app calls `recreate()` for those changes, which is what Android did before,
  but through the app rather than the system.
- The playlist payload's `render_mode` (Ref 38 servers only) is stored, and a change
  restarts the player screen once.
- New code that runs but changes nothing on screen: the per-player render path in the
  stats lines is read from a map (empty in legacy, so it still says `texture_view`).

## Not built

- Reusing one player per zone across items. Each zone item still gets a new player, as
  before. A zone showing a non-video item has no decoder open.
- Rotating video inside the decoder pipeline for portrait/flipped/wall 4K, which would
  let those cases use SurfaceView. They stay on TextureView, so 4K60 in portrait may drop
  frames on mid-range chips.
- Correct screenshot geometry for a rotated stage: video in a rotated stage is placed by
  its axis-aligned position, as before.

## Files

- `player/render/RenderModel.kt`: the rules (policy, display mode matcher, decoder gate,
  decoder budget, fallback, screenshot fallback), all unit-tested.
- `player/render/RenderSettings.kt`: render_mode storage, file probe, decode checks and
  reporting.
- `player/render/DisplayModeController.kt`: the display mode request.
- `remote/FrameCapture.kt`: auto-mode screenshots.
- `res/layout/player_surface.xml`, `res/layout/zone_player_surface.xml`: SurfaceView
  players (auto only).
- Changed: `MainActivity.kt`, `MediaPlayerManager.kt`, `ZoneManager.kt`,
  `PlaylistController.kt`, `ScreenshotCapture.kt`, `VideoStatsTracker.kt`,
  `WebSocketService.kt`, `AndroidManifest.xml`, `strings.xml`.
