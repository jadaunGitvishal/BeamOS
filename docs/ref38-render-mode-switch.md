# Ref 38: switching a screen's rendering mode

**Ref 38 status: Developed, not tested on hardware.**

Each Android screen has a rendering mode:

- **Legacy** (default): today's rendering.
- **Auto**: the new 4K rendering. It is developed but **not yet tested on hardware**;
  see `docs/ref38-rendering.md` and `docs/ref38-hardware-test-plan.md` (Ref 38 Android
  pull request).

## Who can change it

Workspace admins of the screen's workspace, org owners and admins, and platform admins.
Custom roles need **Rendering mode** (`devices.render_mode`) plus **Control screens
remotely** (`devices.control`). Editors, viewers and platform operators can't change it.

## How

- **Portal:** device page → **Remote** tab → **Rendering** → *Legacy* or *Auto (4K
  rendering)*. The control appears only for Android screens and only for users who may
  change it. A confirmation explains what happens.
- **API:** `PUT /api/devices/:id/render-mode` with `{"render_mode": "auto"}` or
  `{"render_mode": "legacy"}`. Session or API token with the `full` scope.

  | Response | Meaning |
  |---|---|
  | 200 `{ changed: true, delivered: true }` | Stored and sent to the online screen now |
  | 200 `{ changed: true, delivered: false }` | Stored; the screen is offline and gets it when it next connects |
  | 200 `{ changed: false }` | It already had that mode (no audit entry, nothing sent) |
  | 400 | `render_mode` isn't `legacy` or `auto` |
  | 403 | Not allowed (see above) |

## What happens

- The value is stored on the device row (`devices.render_mode`, default `legacy`) and
  sent in the playlist payload as `render_mode`. An offline screen picks it up when it
  next connects; nothing expires.
- A screen running the Ref 38 app stores it and, when it differs from the mode it is
  running, restarts its player screen once to apply it (a few seconds of black).
  Older apps ignore the field.
- Every change is written to the audit log as `device_render_mode_changed` with
  `render_mode: <old> -> <new>`, the user, the device and the workspace.
- The device also reports `render_mode_changed` to its event trail when it applies it.
