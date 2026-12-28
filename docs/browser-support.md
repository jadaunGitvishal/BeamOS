# Browser Support

This is BeamOS's browser support statement for its web surfaces:

- **Main app** (`frontend/js/`) — sign-in, displays, content, playlists,
  layouts, schedule, reports, users, roles, settings, served at `/app`.
- **React Dashboard** (`frontend/dashboard-src/`) — the CXO1 Assurance
  Dashboard, served at `/dashboard`.
- **Field Tech app** (`frontend/field-tech-src/`) — the phone web app for
  site visits, served at `/field-tech`.
- **Web player** (`server/player/`) — the browser-based display player,
  served at `/player`.

It does not cover the Android player app (`android/`), which has its own
compatibility notes.

## Support matrix

| Browser | Status | Basis |
|---|---|---|
| **Google Chrome** | ✅ Fully supported | Primary development and QA browser. Features are built and checked in Chrome first. Chrome 159.0.8154.59 was also used on 2026-12-23 to check whether each problem found in Edge was Edge-only (none was). |
| **Microsoft Edge** | ✅ Verified (Ref 29) | Real Microsoft Edge 159.0.4402.78 (Stable, Chromium-based) on Windows 11, tested end to end on 2026-12-23 against commit `6c8bbb7` — see [Edge test results](#microsoft-edge-test-results-ref-29). Microsoft sign-in with a real tenant was **not** tested — see [Not tested](#not-tested). |
| **Safari** | ⚠️ Not tested — platform limitation | Safari does not run on Windows, and this development environment is Windows-only. No Safari testing has been performed. This is a gap, not a claim of support — see [Safari](#safari) below. |
| **Firefox** | Not tested | No Gecko-specific testing has been done. |

## Microsoft Edge test results (Ref 29)

Ref 29 (PMI, Must Have): Microsoft Edge support, with this section as the
written evidence.

### What was tested

| | |
|---|---|
| Browser | Microsoft Edge **159.0.4402.78** (`msedge.exe`, the installed Stable channel build; user agent `… Edg/159.0.0.0`). This is newer than the 159.0.4402.55 Stable release of 2026-12-10, so it was the current Stable build on the test date. |
| Comparison browser | Google Chrome 159.0.8154.59, used only to check whether a problem was Edge-only |
| Date | 2026-12-23 |
| Code | commit `6c8bbb7` (`version3`), dashboard and field-tech bundles built from that commit |
| OS | Windows 11 (build 26300), locale en-US, time zone Asia/Kolkata |
| Server | A local BeamOS server on its own empty scratch database, with test data only: synthetic accounts (`*@example.test`, `+999` mobile numbers, a country code assigned to no country), synthetic images and a synthetic video made for the test, one web player paired during the test. No customer data, no email/SMS sending. |

**Method.** Edge was started normally (a visible window, its own throwaway
profile) and driven through the Chrome DevTools Protocol, which Edge speaks
because it is Chromium-based. Every step used real input events (mouse
clicks, mouse drags, typed text, a chosen file). For each page or step the
run recorded console errors and warnings, uncaught JavaScript errors, failed
requests, every HTTP response of 400 or above, a horizontal-overflow check
(elements spilling past the window), and a screenshot. All screenshots were
then looked at by eye. Every 4xx/5xx response was traced to its cause before
being accepted (see [Responses of 400 or above](#responses-of-400-or-above)).

**Result: no Edge-specific problem found.** 104 page states checked across
the four surfaces. No uncaught JavaScript errors, no layout overflow, no
Edge-only behaviour. Three problems were found that occur in Chrome too, so
they are not Edge issues; they are listed under
[Problems found that are not Edge-specific](#problems-found-that-are-not-edge-specific).
No code was changed for Ref 29.

### The 11 pages from the 2026-09-04 test, repeated

| Page | Result |
|---|---|
| Login (fresh session, credentials, redirect) | ✅ Lands on Displays, session stored. |
| Displays (device list) | ✅ Paired player card with live thumbnail. |
| Device detail | ✅ Including the playlist picker and publish. |
| Settings → Device Provisioning / Registration codes | ✅ Generated a code; it is listed with QR and delete actions. |
| Layout Editor — drag and resize | ✅ Two overlapping zones. Dragging the top zone moved it on all 6 sampled mid-drag positions. After selecting the lower zone, its previously covered resize handle was on top and resized the right zone (40%×40% → 43.9%×45%), the other zone unchanged. The save kept both changes. |
| Dashboard: Overview | ✅ |
| Dashboard: Operations | ✅ |
| Dashboard: Campaigns | ✅ |
| Dashboard: Regions | ✅ |
| Dashboard: Screens | ✅ |
| Dashboard: Device Detail | ✅ Live screenshot of the playing test video shown. |

### Sign-in and account security

Tested before a mobile number + password stopped working. Now a password works only
with the email, and a mobile number only with a one-time code ([sign-in.md](sign-in.md)).

| Step | Result |
|---|---|
| Sign in by email | ✅ |
| Sign in by mobile number | ✅ |
| Wrong password | ✅ "Invalid email, mobile number or password" (expected 401). |
| Forced password change | ✅ A user created with "require a password change" is sent to *Set a new password*; after the change they land on Displays and can sign in by mobile with the new password. |
| Two-factor setup | ✅ QR code and key shown, code confirmed, 10 recovery codes shown. |
| Two-factor sign-in | ✅ Code step after the password, signed in by mobile with an authenticator code. |
| Recovery code | ✅ Signed in by email with a recovery code; "You have 9 left" shown. Reusing the same code is refused (expected 401). |
| Turning two-factor off | ✅ Confirmed with a code; status Off; password-only sign-in works again. |

### Main app (`/app`)

| Page or task | Result |
|---|---|
| Platform Admin → Add user | ✅ Three users created (workspace, role, mobile, password, "require password change"). |
| Roles and permissions | ✅ Roles page, new custom role with permissions saved ("3 of 40"), the custom role offered in the workspace member role picker. |
| Organization members, Workspace members | ✅ Including a field technician. |
| Settings | ✅ Account save, mobile number, password, two-factor, API token (shown once), device provisioning, regions (created one), authentication policy. |
| Content upload | ✅ Image and video upload through the file picker; thumbnails and sizes shown. (Choosing several files at once: see problem 1 below.) |
| Playlists | ✅ Create, add content, reorder controls, publish, assign to a display. (Add-content dialog thumbnails: see problem 2 below.) |
| Schedule | ✅ Add schedule with display, playlist, title, typed start and end times, repeat; shown on the calendar and saved with the typed times. Playlist item schedule block with typed times (08:00–11:30) saved. |
| Reports | ✅ Device report with charts; proof-of-play CSV and PDF downloads. |
| CSV downloads | ✅ Content library, playlists, schedule, proof-of-play and custom report CSVs all downloaded with the right header row and data. |
| Custom report builder, Field operations report | ✅ Preview and export. |
| Layouts, Widgets, Video Walls, Kiosk, Designer, Activity, Help, Teams, Platform Admin, Player Debug Logs | ✅ Each page loads and renders. |

### React Dashboard (`/dashboard`) — every page

Overview, Campaigns, Content delivery, Operations, Regions, Screens, Device
detail, Reconciliation, Pending installs, Issues, plus a direct link to a
device page. ✅ All clean: no console errors, no failed requests, no overflow.

### Field Tech app (`/field-tech`) at phone width

Tested at 390×844 with touch and mobile emulation, location set to a fixed
test position.

| Step | Result |
|---|---|
| Sign in by mobile, sign in by email | ✅ Technician lands on the visit screens. |
| Wrong password | ✅ Error shown (expected 401). |
| A visit | ✅ Workspace → device → visit type → form; the device status is required before submit. |
| Photo upload | ✅ Photo added, GPS fix shown (±12 m), uploaded, "Visit completed" with 1 photo. |
| Management user | ✅ A user who also has a workspace role gets the Reports screens instead, by design; they render correctly at phone width. |

### Web player (`/player`)

| Step | Result |
|---|---|
| Pairing | ✅ Pairing code shown; paired from Displays → Add Display; the player switched from the code to content. |
| Playback | ✅ Images and the video played in turn (video time advancing). |
| Fullscreen | ✅ A click entered fullscreen; leaving fullscreen worked. |
| Losing the network | ✅ Playback continued from cache for the whole outage. With the network cut, the server marked the display offline after about 39 s (connection timeout). Of 86 screenshots taken during three outages, 85 showed content. One capture in the first outage, taken soon after leaving fullscreen, was black. It did not happen again in 85 later captures across two more outages (one of them 2 minutes long), so it is recorded here but not treated as a defect. |
| Recovery | ✅ When the network came back the player reconnected and the server showed it online again within about 6 s. |

The network was cut with the browser's offline mode (DevTools network
emulation), not by unplugging hardware.

### Responses of 400 or above

Each one was traced to its cause. None is an Edge issue.

| Response | Where | Cause |
|---|---|---|
| 401 `POST /api/auth/login` | Wrong-password tests (main app and Field Tech) | Expected refusal. |
| 401 `POST /api/auth/totp/verify` | Reused recovery code | Expected refusal. |
| 403 `GET /api/white-label` | *Set a new password* page | By design, until the forced change is done the server allows only the profile and sign-out requests; the page still asks for branding. Harmless; same in Chrome. |
| 403 `GET /api/content/:id/thumbnail` | Playlist add-content dialog | Problem 2 below. Same in Chrome. |
| 503 `GET /api/teams` | Teams page | By design: Teams is switched off while it is redesigned, and the page says so. |
| `ERR_INTERNET_DISCONNECTED`, WebSocket failures | Web player during the outage | Expected while the network is cut. |

Billing (`#/billing`) sends you back to Displays: by design, billing is
switched off in BeamOS.

### Problems found that are not Edge-specific

Each was checked in Chrome 159 with the same steps and behaves the same, so
none was fixed under Ref 29:

1. **Choosing several files at once in the content upload picker uploads only
   the first one.** `frontend/js/views/content-library.js` clears the file
   input right after starting the upload loop, which empties the list the
   loop is still reading. Drag and drop is not affected.
2. **The playlist "Add content" dialog shows broken thumbnails for content
   that is not in any playlist yet.** The dialog loads thumbnails with a
   plain image link instead of the signed-in request the content library
   page uses, so the server refuses them (403).
3. **The *Set a new password* page logs two console errors** (the 403 above
   and a live-update connection refused for the same reason). The page
   works.

Also seen, harmless: a Chromium deprecation warning about the
`apple-mobile-web-app-capable` tag on `/app`, and autoplay-with-sound being
refused on the web player before any click (it falls back to muted, by
design).

### Not tested

- **Microsoft sign-in with a real Microsoft Entra tenant: not tested.** No
  real tenant was used, so Microsoft sign-in, SSO-only organizations, Entra
  role mapping and SCIM provisioning are unverified in Edge. Google sign-in
  was not tested either.
- Field Tech sign-in by SMS one-time code (switched off on the test server;
  no SMS was sent). The password sign-in was tested.
- A real phone camera and real GPS: the photo came from the file chooser and
  the location was set by the test.
- AM/PM entry by typing "A"/"P" in the time fields. Synthetic key events do
  not change that part of the field in Edge or in Chrome, so it could not be
  tested this way; hours and minutes were typed and saved correctly.
- Uploading by drag and drop (the file picker was tested).
- XLSX downloads, and the content of PDF downloads beyond their size.
- Creating widgets, video walls, kiosk pages and designs; those pages were
  loaded only. The agency portal (`/agency.html`), API docs and public site
  pages.
- HTTPS: the test server ran on plain HTTP on localhost.
- Edge on macOS, Linux, Android or iOS; Legacy Edge (EdgeHTML, end of life);
  Internet Explorer mode; company-managed Edge policies or extensions.
- Playback with sound, very large screens (4K), several monitors.
- Firefox and Safari (see the matrix).

Edge Stable now updates every two weeks. This result is for Edge 159; it
is expected to hold for nearby versions because Edge and Chrome share the
same engine, but each version is not re-tested.

### Earlier pass (2026-09-04)

Edge 152.0.4191.53 was tested on the 11 pages listed above on 2026-09-04,
all clean. Ref 29 repeated those pages on Edge 159 and extended the test as
described above.

## Safari

**Not tested. This is a platform limitation, not an oversight or a claim of
coverage.** Safari does not run on Windows, and every environment used to
develop and test BeamOS during this engagement has been Windows-based, so
there has been no way to launch real Safari at any point.

Concretely un-verified on Safari/WebKit:
- Any WebKit-specific CSS rendering differences (flexbox/grid edge cases,
  custom scrollbar styling, `backdrop-filter` etc.).
- Safari's stricter default behavior around third-party storage/cookies,
  which could affect the dashboard's shared-`localStorage`-token session
  model if the two apps were ever split across origins (they currently are
  not).
- iOS/iPadOS Safari touch-event handling for the Layout Editor's
  mouse-event-based drag and resize (`mousedown`/`mousemove`/`mouseup`) —
  touch browsers typically need these translated from `touchstart` etc.,
  which has not been verified to work or fail either way.
- Video/HLS playback quirks specific to Safari's native `<video>` and
  AVFoundation stack (distinct from the Android player's ExoPlayer, which
  is covered separately).
- The Field Tech app on iPhone Safari (camera capture, location permission).

If Safari support is a requirement, it needs dedicated testing on real macOS
or iOS hardware (or a cloud device lab) — none of which has been available
in this environment. Until then, Safari should be treated as **unverified**,
not assumed compatible on the strength of it also being a modern
standards-based browser.

## How this was produced

Chrome coverage is continuous: it is the browser features are built and
checked against as they are written. The Edge results above are a
dedicated, point-in-time pass (Ref 29, 2026-12-23, commit `6c8bbb7`) run to
produce this document. Re-run it before citing this file as current if
significant UI changes land afterwards. The screenshots and per-page
results from the pass are kept outside the repository.
