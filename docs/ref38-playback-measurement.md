# Ref 38: measuring video playback on a real device (PR 1)

**Ref 38 status: Developed, not tested on hardware.** The rendering changes are in
[ref38-rendering.md](ref38-rendering.md); the runs that would certify them are in
[ref38-hardware-test-plan.md](ref38-hardware-test-plan.md).

PR 1 added measurement only. With `render_mode` on `legacy` (the default) playback is
unchanged: every video renders through TextureView. With `auto`, the `render` field shows
`surface_view` where the new rendering uses a SurfaceView.

## What is measured

| Where | What |
|---|---|
| `VideoStats` log, one `VIDEO_STATS end` line per video (plus a `live` line every 30 s) | rendered, dropped and skipped frames, drop %, observed fps, decoder name, hardware or software, Media3's support verdict for the track, stream codec/size/frame rate, output (surface) size, screen orientation, render path |
| `DecoderCaps` log, once per app start | every video decoder for H.264, H.265, VP9 and AV1: maximum size, size + frame-rate checks for 1080p60, 2160p24/30/50/60 and portrait-encoded 1080x1920p60 / 2160x3840p30/60, performance points (Android 10+), maximum instances (Android 6+), achievable frame rates (Android 6+) |
| `DisplayProbe` log | display output mode (physical size and refresh rate, Android 6+), the UI size the app draws at, all supported modes, and any later mode change |
| On-screen panel | the same values, live. Shown only while **Debug** is on for the device in the dashboard. For setup checks only: official runs have Debug off |

Hardware/software detection is reliable on Android 10+. On older versions, Google's own
software decoders are recognised by name. Any other decoder shows `HW?` (unknown, treated
as hardware).

Drop % is `dropped / (rendered + dropped)`. Skipped frames (decoded but not shown after a
seek or loop) are excluded.

## What the counters do not cover

The frame counters are the app's own: frames the decoder and player dropped or rendered
late. They do **not** see frames lost after the app hands them over (display composition,
the panel, HDMI). A run with 0% dropped in the log can still stutter on screen. Every
real-device run therefore also needs a visual check, and for the 60 fps targets a
slow-motion camera recording of the screen (a moving clip, such as a scrolling test
pattern, makes repeated or skipped frames visible).

## Running it

**Official runs: Debug OFF, adb logs only.** The on-screen panel redraws every second,
which adds work to the UI and can change the result. Use Debug only for the setup check
(right clip, right orientation, decoder picked), then turn it off before the measured run.
All lines below go to logcat whether Debug is on or off.

1. Install the PR 1 build on the device and pair it as usual. Connect adb (USB or network).
2. Assign a playlist containing the test clip (one clip per run, so the numbers belong to
   one format). Clips used for Ref 38: 1080p60, 4K30, 4K50 and 4K60 in H.264, H.265 and VP9.
3. Setup check (optional): in the dashboard, open the device and turn **Debug** on. The
   panel appears in the top left. Check the clip, orientation and decoder, then turn
   **Debug** off. The panel disappears.
4. Restart the app (so the decoder and display report is written at start), then capture
   the logs for the whole run:

   ```
   adb logcat -v time -s VideoStats:* DecoderCaps:* DisplayProbe:* > ref38_<model>_<clip>_<orientation>.log
   ```

5. **Landscape and portrait are separate rows.** Run every clip once with the device in
   landscape and once in portrait (dashboard orientation setting). Report 1080p60 and 4K
   portrait results as their own rows.
6. Take the `VIDEO_STATS end` line (or the last `live` line) as the result for that row.
   Record: model, Android version, chipset, codec, clip, orientation, `decoder`, `hw`,
   `support`, `drop%`, `fps`, `surface`, the `display` line, and the result of the visual /
   slow-motion check.

Results taken with Debug on, or read from the dashboard device log instead of adb, are
setup checks only and don't count as measurements.

For the 1-hour and 24-hour runs, keep a single looping item. Full-screen playback
restarts the player on every loop (the intro screen runs in between), so each loop writes
its own `end` line: add them up for the run totals. A single-item zone loops without
stopping, so its counters accumulate and its last `live` line is the running total.

## Optional: the sample test (debug builds only)

`PlaybackMeasurementSampleTest` plays clips in an empty window, with the panel visible,
and saves a screenshot per clip. It needs a debug build and does not involve the server.

```
adb push h265_4k60.mp4 /data/local/tmp/
adb shell run-as com.remotedisplay.player mkdir -p files/ref38
adb shell run-as com.remotedisplay.player cp /data/local/tmp/h265_4k60.mp4 files/ref38/
adb shell am instrument -w -e class com.remotedisplay.player.player.stats.PlaybackMeasurementSampleTest \
  com.remotedisplay.player.test/androidx.test.runner.AndroidJUnitRunner
```

Run it through `am instrument` as above, not through Gradle's `connectedDebugAndroidTest`,
which uninstalls the app (and its pairing) afterwards.

Emulator results from this test show that the code works. They are **not** performance
results: emulators decode on the host CPU and drop most frames at any resolution.
