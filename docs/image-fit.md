# How images and videos fit a display (Ref 46)

## Display setting

Every display has a fit for full-screen images and videos: **Whole image** (`contain`, the
default), **Fill and crop** (`cover`) or **Stretch** (`fill`). Set it on the display's page or
with `PUT /api/devices/{id}` `{"fit_mode": "cover"}`. It needs the same permission as the
orientation (`devices.edit`).

- An online display changes right away, without restarting the item. An offline one changes when
  it connects again. Players keep the setting for an offline restart.
- The Android app needs a version that includes Ref 46. Older ones keep showing the whole image.
- The Tizen player doesn't use this setting.
- YouTube and widgets are not affected.

What decides the fit:

| What the display shows | Fit |
|---|---|
| Video wall | Stretched over the whole wall |
| Layout with two or more zones | Each zone's own fit |
| Layout with one zone | The zone's fit (exception below) |
| Anything else | The display's setting |

## One-zone layouts from before this change

Android and web players used to ignore the fit of a one-zone layout and always show the whole
image. On the first start after the update, the server finds one-zone layouts whose stored fit
is something else and marks them `use_zone_fit = 0`. They keep their look: the display's own
setting applies, which starts as "whole image". The server log says how many there are and how
many displays use them. The layout editor shows a note on such a layout. Changing its fit, or
ticking the box there, applies the zone's fit.

The stored fit isn't changed, because the Tizen player already uses it.

To count them before updating:

```sql
SELECT COUNT(*) AS layouts,
       COALESCE(SUM((SELECT COUNT(*) FROM devices d WHERE d.layout_id = one.layout_id)), 0) AS displays
FROM (SELECT layout_id FROM layout_zones
      GROUP BY layout_id HAVING COUNT(*) = 1 AND MAX(fit_mode) <> 'contain') one;
```

After updating: `SELECT id, name FROM layouts WHERE use_zone_fit = 0;`

## Image quality on Android

Images are decoded at the pixels they cover on screen, taking the fit into account, or at their
own size if that is smaller. The target is the turned screen in portrait, the whole wall on a
video wall, or the zone. If that area grows, the image is loaded again; the old one stays on
screen until the new one is ready.

An image may take a third of the app's memory, at most 96 MB, and no side may exceed what the
graphics chip can draw. Only an image over those limits is decoded below its shown size. If
memory still runs out, the next smaller size is used.

## Photos stored sideways (EXIF)

The Android player now turns JPEG, PNG and WebP photos upright, as browsers do. Uploads record
the upright width and height and make an upright thumbnail. Files uploaded earlier keep their
recorded size and thumbnail until they are replaced.
