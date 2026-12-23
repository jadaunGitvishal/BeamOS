// Signed-in image loading for content thumbnails and previews.
//
// A plain <img src="/api/content/:id/thumbnail"> can't send the Bearer token, and
// the content thumbnail/file endpoints refuse an anonymous request for content that
// no playlist or widget uses yet (routes/public-content.js). So images are written
// as <img data-auth-src="..."> and this module fetches them with the token and swaps
// in an object URL. IntersectionObserver keeps it lazy so a long list stays under
// the /api/content rate limit.
//
// Thumbnails are small and pickers re-render their lists on every click, so a
// thumbnail's object URL is kept for the page's lifetime and reused instead of being
// fetched again. Other images (full-size previews) are fetched each time and their
// object URL is revoked once loaded, as before.

const thumbCache = new Map(); // url -> Promise<objectURL>

function fetchObjectUrl(url) {
  return fetch(url, { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } })
    .then((r) => (r.ok ? r.blob() : Promise.reject(r.status)))
    .then((blob) => URL.createObjectURL(blob));
}

export function loadAuthImage(img) {
  const url = img.dataset.authSrc;
  if (!url) return;
  delete img.dataset.authSrc;
  const isThumb = /\/thumbnail(\?|$)/.test(url);
  let p;
  if (isThumb) {
    p = thumbCache.get(url);
    if (!p) {
      p = fetchObjectUrl(url);
      thumbCache.set(url, p);
      p.catch(() => thumbCache.delete(url)); // let a later render retry
    }
  } else {
    p = fetchObjectUrl(url).then((obj) => {
      img.addEventListener('load', () => URL.revokeObjectURL(obj), { once: true });
      return obj;
    });
  }
  p.then((obj) => { img.src = obj; }).catch(() => { img.style.opacity = '0.25'; });
}

let observer = null;
export function hydrateAuthImages(root) {
  if (!root) return;
  const imgs = root.querySelectorAll('img[data-auth-src]');
  if (typeof IntersectionObserver === 'undefined') { imgs.forEach(loadAuthImage); return; }
  if (!observer) {
    observer = new IntersectionObserver((entries, obs) => {
      for (const e of entries) if (e.isIntersecting) { obs.unobserve(e.target); loadAuthImage(e.target); }
    }, { rootMargin: '300px' });
  }
  imgs.forEach((img) => {
    // Already fetched: show it now rather than waiting for the observer, so a list
    // that re-renders on a click doesn't blank out images that were on screen.
    if (thumbCache.has(img.dataset.authSrc)) loadAuthImage(img);
    else observer.observe(img);
  });
}
