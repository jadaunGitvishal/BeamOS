'use strict';

// Ref 46: how full-screen images and videos fit the display.
//   contain = whole image (default), cover = fill and crop, fill = stretch.
const FIT_MODES = ['contain', 'cover', 'fill'];

const normalizeFit = (v) => (FIT_MODES.includes(v) ? v : 'contain');

// The fit the players use full screen. A one-zone layout plays full screen, so its zone's fit
// wins over the display's own setting - unless the layout is from before this was applied and
// nobody has chosen its fit since (use_zone_fit = 0): then the display's setting stays in
// charge, so an update never changes what is on screen. Video walls and multi-zone layouts
// don't use this value.
function screenFit(deviceFit, layout) {
  const zones = (layout && layout.zones) || [];
  if (zones.length === 1 && layout.use_zone_fit) return normalizeFit(zones[0].fit_mode);
  return normalizeFit(deviceFit);
}

// use_zone_fit of an imported layout. An export from before Ref 46 doesn't have it: the same
// rule as below, so the layout looks as it did when it was exported.
function importedUseZoneFit(layout, allZones) {
  if (layout.use_zone_fit !== undefined && layout.use_zone_fit !== null) return layout.use_zone_fit ? 1 : 0;
  const zones = (allZones || []).filter((z) => z.layout_id === layout.id);
  return zones.length === 1 && (zones[0].fit_mode || 'cover') !== 'contain' ? 0 : 1;
}

// layouts.use_zone_fit for databases from before Ref 46. One-zone layouts whose zone isn't on
// "whole image" were shown as "whole image" by the Android and web players: they are marked 0
// and keep that look. Everything else gets 1. Each step checks first, so a run that was cut
// short is completed by the next one. Returns null when there was nothing to do, else
// { layouts, displays }: how many layouts were kept as they were, and the displays on them.
async function repairLayoutZoneFit(db) {
  const column = () => db
    .prepare("SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'layouts' AND COLUMN_NAME = 'use_zone_fit'")
    .get();
  const col = await column();
  if (col && col.nullable === 'NO') return null;
  if (!col) await db.exec('ALTER TABLE layouts ADD COLUMN use_zone_fit TINYINT(1) NULL');
  await db.prepare(`
    UPDATE layouts l
    JOIN (SELECT layout_id FROM layout_zones GROUP BY layout_id HAVING COUNT(*) = 1 AND MAX(fit_mode) <> 'contain') z
      ON z.layout_id = l.id
    SET l.use_zone_fit = 0 WHERE l.use_zone_fit IS NULL`).run();
  await db.prepare('UPDATE layouts SET use_zone_fit = 1 WHERE use_zone_fit IS NULL').run();
  await db.exec('ALTER TABLE layouts MODIFY COLUMN use_zone_fit TINYINT(1) NOT NULL DEFAULT 1');
  const kept = await db.prepare('SELECT COUNT(*) AS n FROM layouts WHERE use_zone_fit = 0').get();
  const on = await db.prepare('SELECT COUNT(*) AS n FROM devices d JOIN layouts l ON l.id = d.layout_id WHERE l.use_zone_fit = 0').get();
  return { layouts: Number(kept.n), displays: Number(on.n) };
}

module.exports = { FIT_MODES, normalizeFit, screenFit, importedUseZoneFit, repairLayoutZoneFit };
