# When the Android and web players count a play

Status: built and unit-tested. Not tested on an emulator or a device.

## The rule

A play is logged only once its item is really on screen. This applies to full screen and to zones.

| Item | The play starts when | Its end says completed when |
|---|---|---|
| Video (file or stream) | its first frame is drawn (after the 4 s intro on full screen) | it plays to the end, or a live stream's duration elapses |
| Image | its picture is set on screen | its duration elapses |
| Widget, YouTube | it is loaded (a WebView gives no reliable on-screen signal) | its duration elapses |

- **A video or image that fails before it shows logs nothing.** For example: a decoder error, an image that can't be read, a failed download, or a missing content id.
- **A play that fails partway is ended with `completed = false`.** For example: a decoder error mid-video.
- **A play that is cut short is also ended with `completed = false`.** For example:
  - the item's new file is stored and replaces it on screen;
  - the item is removed;
  - a zone layout takes over the screen;
  - a zone is torn down.
- Lone items in a zone still log one play per duration (one per loop for a video). Each of those plays ends as completed.
- Wall followers still log nothing. The wall leader logs plays.

Before this change, a play was logged as soon as the item was chosen, which was before the intro and before the file loaded. Every end was also sent as `completed = true`. So a video that failed to decode still counted as a completed play of about 1 second, and so did an image that never loaded.

## Which existing reports this changes

All of them read the `play_logs` table. No server code changed. The numbers change because Android devices with this build send fewer rows, and send honest `completed` values.

| Report | What it shows | Effect |
|---|---|---|
| Reports → Proof of play summary (`GET /api/reports/summary`, `lib/proof-of-play.js`) and the scheduled report digest emails (`services/report-digest.js`) | total plays, plays per content, device, hour and day, play seconds, completed plays per content | Fewer plays: failed items no longer count. Play seconds no longer include the 4 s intro or load time. Completed plays drop where items failed partway or were cut short. |
| Reports → play log list and CSV/XLSX/PDF export (`GET /api/reports/plays`, `/export`) | one row per play | No rows for items that never showed. The "Completed" column now says "No" for failed and cut-short plays. |
| Dashboard Overview: play volume and completion rate (`routes/dashboard-overview.js`) | total plays, completed plays, completion rate | Total plays go down. The completion rate becomes meaningful: before, it was about 100% for Android devices whenever every play had ended. |
| Dashboard Content: plays per content and the proof-of-play timeline (`routes/dashboard-content.js`) | plays, seconds and completed plays per content; individual rows | Same as the summary. |
| Campaign delivery: actual vs planned plays (`lib/campaign-delivery.js`, campaign detail) | `COUNT(*)` of plays of the campaign's content | Actual plays go down where content failed. Delivery percentages can fall. |
| Custom report builder, proof-of-play fields (`lib/report-fields.js`, `pop_*`) | play rows and the "Completed" field | Same as the play log. |

Not affected: uptime, runtime and SLA reports (they read device status, not plays). Devices on older Android builds keep the old counting until they are updated.

## Web player

The web player (`server/player/index.html`) follows the same rule, for full screen and zones (`server/lib/player-zone-plays.js`):

- A video counts from its `playing` event, an image once it has loaded, a YouTube video from its "playing" state, and a widget once it is loaded.
- An item that fails before it shows logs nothing. A video, image or YouTube error mid-play ends the play as not completed.
- A play that is cut short ends as not completed: the playlist re-anchors, the surface is re-attached, the playlist is emptied, or zones are torn down.
- A lone looping video logs one play per loop.
- A video error in a rotating zone moves on to the next item after 3 s.
- Zone plays carry their zone. No full-screen play is logged while a multi-zone layout fills the screen.

## Not tested

- No emulator, device or browser run was done. Only the unit tests and the build were run.
- The first-frame signal (`onRenderedFirstFrame`) was not checked on real hardware, including the SurfaceView path from the Ref 38 rendering PR.
- No real play counts were compared before and after the change.
