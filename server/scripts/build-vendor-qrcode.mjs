// Builds frontend/vendor/qrcode.js: the SVG part of the `qrcode` package (already a
// server dependency, MIT) as one ES module for the web app's two-factor setup, so the
// QR code is drawn in the browser and the secret never goes to a third-party service.
// Run from server/: node scripts/build-vendor-qrcode.mjs
import { build } from "vite";
import { fileURLToPath, URL } from "node:url";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const outDir = fileURLToPath(new URL("../../frontend/vendor", import.meta.url));
const qrDir = fileURLToPath(new URL("../node_modules/qrcode/lib", import.meta.url)).replace(/\\/g, "/");
const work = mkdtempSync(path.join(tmpdir(), "qrcode-vendor-"));
const entry = path.join(work, "entry.js");
writeFileSync(entry, `
import QRCode from "${qrDir}/core/qrcode.js";
import SvgTag from "${qrDir}/renderer/svg-tag.js";
// toSvg(text, options) -> an <svg> string. options as in qrcode's toString({ type: "svg" }).
export function toSvg(text, options = {}) {
  return SvgTag.render(QRCode.create(text, options), options);
}
`);
try {
  await build({
    configFile: false,
    logLevel: "warn",
    build: {
      outDir,
      emptyOutDir: false,
      lib: { entry, formats: ["es"], fileName: () => "qrcode.js" },
      minify: true,
    },
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}
