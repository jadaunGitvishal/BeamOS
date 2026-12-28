# Storage, cache and memory on displays (Ref 53)

Applies to the Android player, from the app version that includes Ref 53.

## Free-space limit

The app keeps 500 MB of the display's storage free. Before a download it checks that the file
fits above that limit, next to other downloads that are still running.

1. If it doesn't fit, files that no playlist on the display needs are deleted, the least
   recently used first. Nothing is deleted if even that wouldn't make enough room.
2. If there is still no room, the file is not downloaded. The display keeps playing what is
   stored, and the previous playlist if nothing of the new one is stored. A display with
   nothing else to play shows "Not enough storage on this display".
3. The display reports it once per file (again after an app restart). It appears in the
   display's activity list in the dashboard as "Not enough storage to download new content".
4. The file is tried again with every playlist sync, about once a minute. That check is made
   on the display and uses no data.

A display that has less than 500 MB free after deleting unused files gets no new files until
there is room. Earlier versions went below the limit.

Files left by interrupted downloads are removed when the player starts.

## Space used and "Clear cache"

The display page shows the space taken by stored BeamOS content (`content_cache_mb` in the API).
Displays that don't report it (older Android apps, web and Tizen players) show "Unknown" or no
value.

"Clear cache" on the display page or in a group's command list sends the `clear_cache` command
(`POST /api/devices/{id}/command`, `POST /api/groups/{id}/command`). It needs the "Control
screens remotely" permission and is written to the audit log like other commands. The display
deletes only files that neither the current playlist nor a kept previous one needs, so playback
goes on, also without a connection. If the display doesn't know its playlist yet, or is
suspended, it deletes nothing. The result appears in the display's activity list.

An offline display gets the command only if it reconnects within 30 seconds. A group command
goes to online displays only.

## Memory

- The WebView of a zone is stopped and destroyed whenever the zone shows something else.
- The full-screen WebView is created when first needed. Its page and sound stop when an image
  or video follows, and it is destroyed when the player screen closes.
- When Android reports low memory, the app releases what isn't on screen. What is playing stays.
- If Android ends the WebView's process, the page is loaded again instead of the app closing.
- The WebView's own disk cache is emptied when it exceeds 100 MB, checked at most once an hour.
  Saved data of web pages is kept.
