// Ref 46: the web player's full-screen fit ("contain" | "cover" | "fill"), sent by the server
// as fit_mode in the playlist payload. Zones and video walls set their own fit.
//
// Pure + dependency-free so it is unit-testable without a DOM.
// Dependency-free UMD: Node (require) + browser (window.PlayerFit).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PlayerFit = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var KEY = 'rd_fit_cache';

  // Unknown or missing (an older server, an older cache) = whole image, as always.
  function normalize(v) {
    return v === 'cover' || v === 'fill' ? v : 'contain';
  }

  // Kept across restarts, so an offline start shows the same fit.
  function save(storage, fit) {
    try { storage.setItem(KEY, normalize(fit)); } catch (e) { /* storage full or blocked */ }
  }
  function load(storage) {
    try { return normalize(storage.getItem(KEY)); } catch (e) { return 'contain'; }
  }

  // Change what is on screen now, without reloading it. Only the container's own video/img
  // (full screen): zones and wall stages are nested deeper and are left alone.
  function apply(container, fit) {
    var kids = (container && container.children) || [];
    for (var i = 0; i < kids.length; i++) {
      var tag = String(kids[i].tagName || '').toUpperCase();
      if (tag === 'VIDEO' || tag === 'IMG') kids[i].style.objectFit = normalize(fit);
    }
  }

  return { normalize: normalize, save: save, load: load, apply: apply };
});
