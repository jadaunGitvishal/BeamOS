# Ref 38: hardware test plan

**Status: Developed, not tested on hardware.** Every result below is empty until it has
been run on a real device. Emulator runs prove that the code works; they never count as
4K, frame-rate or dropped-frame results, because emulators decode on the host CPU.

What the new rendering does is described in [ref38-rendering.md](ref38-rendering.md);
what the counters mean is in [ref38-playback-measurement.md](ref38-playback-measurement.md).

## Targets

| Target | Pass mark |
|---|---|
| 4K output | The `DisplayProbe` log shows a 2160p display mode while a 4K clip plays, and the `VIDEO_STATS` line shows `render=surface_view` for full-screen landscape |
| Dropped frames, 1-hour run | Under 0.1% (`drop%` summed over the run: total dropped ÷ (total rendered + total dropped)) |
| Smoothness | No visible stutter in the camera check (below) |
| 24-hour run | No crash, no app restart, no stutter, no overheating: the device stays below its thermal throttling state, and the app's memory doesn't keep growing |
| Unsupported clips | A clip the device can't decode is skipped with a `content_unsupported` event and a clear reason in the log; it never loops fast or shows a black screen |

## Device setup

1. A real Android TV box or signage player with 4K HDMI output, connected to a 4K TV or
   monitor that offers both 50 Hz and 60 Hz modes. Record the model, Android version and
   chipset.
2. Install the Ref 38 build (both Ref 38 pull requests merged) and pair the device as
   usual. Connect adb over USB or the network.
3. Turn the screen's `render_mode` to **auto** (workspace admins only, needs PR #24):
   portal device page → **Remote** tab → **Rendering** → *Auto (4K rendering)*, or the
   same select on the React dashboard's device page. The player screen restarts once.
   The log shows `render_mode=auto`:

   ```
   adb logcat -d -s RenderSettings:* Render:*
   ```

   To go back, choose **Legacy**. Legacy rows in the table below are run the same way
   with the setting on Legacy.
4. Leave **Debug** off for every measured run (the on-screen panel adds work). Use it
   only to check the setup, then turn it off.
5. Note the room temperature and that the box has its normal ventilation.

## The 12 test clips

Each 60 seconds long, a moving test pattern (for example a scrolling grid with a frame
counter), so repeated or skipped frames are visible on camera.

| # | Codec | Size | Frame rate |
|---|---|---|---|
| 1 | H.264 | 1920x1080 | 60 |
| 2 | H.264 | 3840x2160 | 30 |
| 3 | H.264 | 3840x2160 | 50 |
| 4 | H.264 | 3840x2160 | 60 |
| 5 | H.265 | 1920x1080 | 60 |
| 6 | H.265 | 3840x2160 | 30 |
| 7 | H.265 | 3840x2160 | 50 |
| 8 | H.265 | 3840x2160 | 60 |
| 9 | VP9 | 1920x1080 | 60 |
| 10 | VP9 | 3840x2160 | 30 |
| 11 | VP9 | 3840x2160 | 50 |
| 12 | VP9 | 3840x2160 | 60 |

Example (ffmpeg): `ffmpeg -f lavfi -i testsrc2=size=3840x2160:rate=60 -t 60 -c:v libx265 -pix_fmt yuv420p clip08_h265_2160p60.mp4`

## Running one row

1. Assign a playlist with **one** clip (so the numbers belong to one format), with the
   orientation for that row. Wait until it is stored (the log shows `Stored`).
2. Restart the app, so the decoder and display report is written at the start.
3. Capture the logs for the whole run:

   ```
   adb logcat -v time -s VideoStats:* DecoderCaps:* DisplayProbe:* DisplayMode:* PlaybackGate:* Render:* FrameCapture:* > ref38_<model>_<clip>_<orientation>_<hz>.log
   ```

4. Sample temperature and memory every 10 minutes in a second terminal:

   ```
   while true; do
     date
     adb shell dumpsys thermalservice | grep -i -E "status|temperature" | head -5
     adb shell dumpsys meminfo com.remotedisplay.player | grep -E "TOTAL( PSS)?:"
     sleep 600
   done > ref38_<model>_<clip>_thermal_memory.log
   ```

   (`dumpsys thermalservice` needs Android 10+. On older devices use
   `adb shell cat /sys/class/thermal/thermal_zone*/temp`.)

5. Full-screen playback restarts the player on every loop, so each loop writes its own
   `VIDEO_STATS end` line. Add them up for the run total.

## Switching to auto: what to check once per device

| Check | Expected |
|---|---|
| Full screen, landscape, Android 7+ | `render=surface_view` in `VIDEO_STATS` |
| Portrait, flipped, video wall | `render=texture_view` |
| Zones, not overlapping | the largest video zone `surface_view`, the others `texture_view` (`Zone: render plan` log line) |
| A 4K playlist on a box that starts at 1080p | `display mode requested: 3840x2160@...` once, then `DISPLAY changed` |
| A 25/50 fps playlist on a 60 Hz output | a 50 Hz mode requested once (if the display offers 50 Hz) |
| A second mode change within 10 minutes | refused with "the last switch was ...s ago" |
| Remote-view screenshot during SurfaceView video | the video frame is shown, never a black area; PiP and intro appear above it |
| A clip the device can't decode (for example 4K on a 1080p-only decoder) | skipped, `UNSUPPORTED` in the log, one `content_unsupported` event in the dashboard per day, other items keep playing |
| A playlist where nothing can play | the "can't play on this display" message, re-checked every 60 s |
| Legacy (switch back) | everything `texture_view`, no display mode requests |

## Runs

- **Short runs (10 minutes):** every clip, landscape, both 60 Hz and 50 Hz outputs.
- **1-hour runs:** clips 4, 8 and 12 (4K60) in landscape at 60 Hz; clips 3, 7 and 11
  (4K50) at 50 Hz; the best 4K60 clip in portrait; clip 1 (1080p60) in portrait.
- **24-hour run:** the best 4K60 clip, landscape, looping; then a mixed playlist (4K
  video, 1080p video, images, a widget, a YouTube item) with PiP and the intro screen on.
- **Camera check:** in every 1-hour run, film the screen for 30 seconds with a phone in
  slow motion (240 fps if available) at a moving part of the pattern. Look for repeated
  frames, skipped frames and judder. Record the result as "smooth" or what was seen.

The frame counters only see frames the app drops. Frames lost later (composition, the
panel, HDMI) only show on camera, so a 0% log result with visible stutter is a fail.

## Results

Every row is **not tested** until it has been run on real hardware.

| Device model | Android | Chipset | render_mode | Clip | Orientation | Output | Run | render | decoder (HW/SW) | Display mode seen | Dropped % | Camera check | Max temperature / throttling | Memory start → end | Result |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| | | | auto | 1 H.264 1080p60 | landscape | 60 Hz | 10 min | | | | | | | | not tested |
| | | | auto | 2 H.264 2160p30 | landscape | 60 Hz | 10 min | | | | | | | | not tested |
| | | | auto | 3 H.264 2160p50 | landscape | 50 Hz | 1 hour | | | | | | | | not tested |
| | | | auto | 4 H.264 2160p60 | landscape | 60 Hz | 1 hour | | | | | | | | not tested |
| | | | auto | 5 H.265 1080p60 | landscape | 60 Hz | 10 min | | | | | | | | not tested |
| | | | auto | 6 H.265 2160p30 | landscape | 60 Hz | 10 min | | | | | | | | not tested |
| | | | auto | 7 H.265 2160p50 | landscape | 50 Hz | 1 hour | | | | | | | | not tested |
| | | | auto | 8 H.265 2160p60 | landscape | 60 Hz | 1 hour | | | | | | | | not tested |
| | | | auto | 9 VP9 1080p60 | landscape | 60 Hz | 10 min | | | | | | | | not tested |
| | | | auto | 10 VP9 2160p30 | landscape | 60 Hz | 10 min | | | | | | | | not tested |
| | | | auto | 11 VP9 2160p50 | landscape | 50 Hz | 1 hour | | | | | | | | not tested |
| | | | auto | 12 VP9 2160p60 | landscape | 60 Hz | 1 hour | | | | | | | | not tested |
| | | | auto | 1 H.264 1080p60 | portrait | 60 Hz | 1 hour | | | | | | | | not tested |
| | | | auto | best 4K60 clip | portrait | 60 Hz | 1 hour | | | | | | | | not tested |
| | | | auto | best 4K50 clip | portrait | 50 Hz | 10 min | | | | | | | | not tested |
| | | | auto | best 4K60 clip | landscape | 60 Hz | 24 hours | | | | | | | | not tested |
| | | | auto | mixed playlist | landscape | 60 Hz | 24 hours | | | | | | | | not tested |
| | | | legacy | best 4K60 clip | landscape | 60 Hz | 1 hour | | | | | | | | not tested |

## Report

For each device: model, Android version, chipset, the highest level passed (for example
"2160p60 H.265 landscape, 0.04% dropped, smooth"), and which rows failed and why. Keep
untested rows marked "not tested".
