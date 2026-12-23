# Vendored front-end libraries

Third-party libraries committed directly to the repo (not fetched from a CDN or built
from npm) so self-hosted / air-gapped instances work with no external dependency and no
build step.

## redoc.standalone.js
- **Library:** Redoc — renders the OpenAPI reference served at `/docs`.
- **Version:** 2.3.9
- **Source:** https://cdn.redoc.ly/redoc/v2.3.9/bundles/redoc.standalone.js
- **Why committed:** the API reference must render on offline instances — no CDN, no build step.
- **Regenerate / update:**
  ```sh
  curl -sL https://cdn.redoc.ly/redoc/v2.3.9/bundles/redoc.standalone.js \
    -o frontend/vendor/redoc.standalone.js
  # drop the trailing sourcemap comment (the .map is intentionally not vendored)
  sed -i '/sourceMappingURL=redoc.standalone.js.map/d' frontend/vendor/redoc.standalone.js
  ```

## qrcode.js
- **Library:** node-qrcode (core encoder + SVG renderer only) — draws the QR code on the
  two-factor setup screen in Settings, in the browser, so the secret is never sent to
  another service.
- **Version:** 1.5.4 (MIT), the same `qrcode` package the server already depends on.
- **Exports:** `toSvg(text, options)` → an `<svg>` string.
- **Regenerate / update** (after bumping `qrcode` in `server/package.json`):
  ```sh
  cd server && node scripts/build-vendor-qrcode.mjs
  ```
