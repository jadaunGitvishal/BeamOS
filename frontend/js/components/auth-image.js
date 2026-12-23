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
// fetched again. When a content item's file is replaced or the item is deleted,
// forgetContentImages(id) drops that entry (see below). Other images (full-size
// previews) are fetched each time and their object URL is revoked once loaded.

const thumbCache = new Map(); // url -> Promise<objectURL>
// Forgotten thumbnail URLs: the next fetch revalidates with the server instead of
// trusting the browser's HTTP cache (a proxied remote thumbnail is cacheable for a day).
const refetch = new Set();
const forgotten = new WeakSet(); // thumbnail promises dropped by forgetContentImages

const thumbUrl = (contentId) => `/api/content/${contentId}/thumbnail`;

function fetchObjectUrl(url, fresh) {
  return fetch(url, {
    headers: { Authorization: `Bearer ${localStorage.getItem('token')}` },
    cache: fresh ? 'no-cache' : 'default',
  })
    .then((r) => (r.ok ? r.blob() : Promise.reject(r.status)))
    .then((blob) => URL.createObjectURL(blob));
}

function thumbPromise(url) {
  let p = thumbCache.get(url);
  if (p) return p;
  p = fetchObjectUrl(url, refetch.delete(url));
  thumbCache.set(url, p);
  p.then(
    // Forgotten while the request was running: its image may be the old one, so
    // nothing keeps it.
    (obj) => { if (forgotten.has(p)) URL.revokeObjectURL(obj); },
    () => { if (thumbCache.get(url) === p) thumbCache.delete(url); }, // let a later render retry
  );
  return p;
}

export function loadAuthImage(img) {
  const url = img.dataset.authSrc;
  if (!url) return;
  delete img.dataset.authSrc;
  if (/\/thumbnail(\?|$)/.test(url)) {
    const p = thumbPromise(url);
    const settle = (obj) => {
      if (forgotten.has(p)) {
        // Forgotten while this image waited: load the current one.
        img.dataset.authSrc = url;
        loadAuthImage(img);
      } else if (obj) img.src = obj;
      else img.style.opacity = '0.25';
    };
    p.then(settle, () => settle(undefined));
    return;
  }
  fetchObjectUrl(url)
    .then((obj) => {
      img.addEventListener('load', () => URL.revokeObjectURL(obj), { once: true });
      img.src = obj;
    })
    .catch(() => { img.style.opacity = '0.25'; });
}

// Call after a content item's file is replaced or the item is deleted. Drops the
// cached thumbnail and releases its object URL, also when its request is still
// running. Images on the page that show the old thumbnail load the current one (or
// fade out, if the item is gone); lists rendered later fetch it again.
export function forgetContentImages(contentId) {
  const url = thumbUrl(contentId);
  const p = thumbCache.get(url);
  thumbCache.delete(url);
  refetch.add(url);
  if (!p) return;
  forgotten.add(p);
  p.then((obj) => {
    document.querySelectorAll('img').forEach((img) => {
      if (img.src !== obj) return;
      img.removeAttribute('src');
      img.dataset.authSrc = url;
      loadAuthImage(img);
    });
    URL.revokeObjectURL(obj);
  }, () => {});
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
