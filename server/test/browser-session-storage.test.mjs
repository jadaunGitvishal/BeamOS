// Signing out, or a session that ends or expires, leaves no user details in the browser:
// the main app (frontend/js), the dashboard and the field app. The React apps are bundled
// with the esbuild that Vite ships and run under jsdom. No server, no database.

import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM, VirtualConsole } from "jsdom";

const require = createRequire(import.meta.url);
const viteRequire = createRequire(require.resolve("vite"));
const esbuild = require(viteRequire.resolve("esbuild"));
const FRONTEND = fileURLToPath(new URL("../../frontend/", import.meta.url));

const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "http://localhost/dashboard", virtualConsole: new VirtualConsole() });
for (const k of ["window", "document", "localStorage", "sessionStorage"]) globalThis[k] = k === "window" ? dom.window : dom.window[k];
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = (seconds) => `${b64({ alg: "HS256" })}.${b64({ id: "u1", exp: Math.floor(Date.now() / 1000) + seconds, x: "??>>~~" })}.sig`;
const reply = (status, body = {}) => ({ status, ok: status < 300, json: async () => body });
const DETAILS = JSON.stringify({ name: "Ann", email: "ann@x.test" });
function signedIn(seconds = 3600, [t, u] = ["token", "user"]) {
  localStorage.clear();
  localStorage.setItem(t, token(seconds));
  localStorage.setItem(u, DETAILS);
}
const saved = () => Object.keys(localStorage).sort();

async function bundle(entry, plugins = []) {
  const out = await esbuild.build({ stdin: { contents: entry, resolveDir: FRONTEND, loader: "jsx" }, bundle: true, write: false, format: "esm", platform: "browser", jsx: "automatic", loader: { ".js": "jsx" }, external: ["react", "react/jsx-runtime", "react-dom"], plugins });
  const tmp = fileURLToPath(new URL(`../.tmp-storage-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`, import.meta.url));
  fs.writeFileSync(tmp, out.outputFiles[0].text);
  try { return await import(pathToFileURL(tmp).href); } finally { fs.rmSync(tmp, { force: true }); }
}

async function mount(Component) {
  const React = (await import("react")).default;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const act = React.act;
  await act(async () => { root.render(React.createElement(Component)); });
  await act(async () => { await new Promise((r) => setImmediate(r)); });
  return { act, unmount: () => act(async () => root.unmount()) };
}

test("main app: sign-out, a refused session, an ended session, and a late answer", async () => {
  const api = await bundle('export * from "./js/api.js";');

  signedIn();
  api.signOut();
  assert.deepEqual(saved(), []);

  signedIn();
  globalThis.fetch = async () => reply(401);
  await assert.rejects(api.api.getMe());
  assert.deepEqual(saved(), []);

  signedIn(-10);
  api.clearEndedSession();
  assert.deepEqual(saved(), [], "expired while the page was closed");
  localStorage.setItem("user", DETAILS);
  api.clearEndedSession();
  assert.deepEqual(saved(), [], "details without a session");
  signedIn();
  api.clearEndedSession();
  assert.deepEqual(saved(), ["token", "user"], "an open session stays");
  localStorage.setItem("token", "not-a-jwt");
  api.clearEndedSession();
  assert.deepEqual(saved(), ["token", "user"], "an unreadable token: the server decides");

  localStorage.clear();
  api.saveUser({ name: "Ann" });
  assert.deepEqual(saved(), [], "an answer after sign-out is not saved");
});

test("main app: the session is only cleared, and the details only saved, through js/api.js", () => {
  const found = [];
  for (const f of fs.readdirSync(path.join(FRONTEND, "js"), { recursive: true }).filter((x) => String(x).endsWith(".js"))) {
    const name = String(f).replaceAll("\\", "/");
    // views/login.js saves the details together with a new session.
    if (["api.js", "views/login.js"].includes(name)) continue;
    if (/removeItem\(\s*['"](token|user)['"]|setItem\(\s*['"]user['"]/.test(fs.readFileSync(path.join(FRONTEND, "js", name), "utf8"))) found.push(name);
  }
  assert.deepEqual(found, []);
  const app = fs.readFileSync(path.join(FRONTEND, "js/app.js"), "utf8");
  assert.ok(app.indexOf("clearEndedSession();") < app.indexOf("connectSocket();"), "cleared before the app starts");
});

for (const [what, app] of Object.entries({
  dashboard: {
    keys: ["token", "user"],
    load: async () => (await bundle(`
      import { SessionProvider, SessionContext } from "./dashboard-src/src/context/SessionContext.jsx";
      import AuthPlaceholder from "./dashboard-src/src/components/AuthPlaceholder.jsx";
      import { useContext } from "react";
      function Gate() {
        const s = useContext(SessionContext);
        globalThis.signOutOfApp = s.logout;
        return s.authState === "unauthenticated" ? <AuthPlaceholder /> : null;
      }
      export default () => <SessionProvider><Gate /></SessionProvider>;`)).default,
  },
  "field app": {
    keys: ["ft_token", "ft_user"],
    load: async () => (await bundle('export { default } from "./field-tech-src/src/App.jsx";', [{
      name: "screens",
      setup(b) {
        b.onResolve({ filter: /screens\// }, (a) => ({ path: a.path, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default ({ onLogout }) => { if (onLogout) globalThis.signOutOfApp = onLogout; return null; };", loader: "jsx" }));
      },
    }])).default,
  },
})) {
  test(`${what}: sign-out, a refused session, expired while closed, expired while open`, async (t) => {
    const App = await app.load();
    const open = async (seconds, status = 200) => {
      signedIn(seconds, app.keys);
      globalThis.fetch = async () => reply(status, { id: "u1", name: "Ann" });
      return mount(App);
    };

    let page = await open(3600);
    assert.deepEqual(saved(), app.keys);
    await page.act(async () => globalThis.signOutOfApp());
    assert.deepEqual(saved(), [], "sign-out");
    await page.unmount();

    page = await open(3600, 401);
    assert.deepEqual(saved(), [], "refused by the server");
    await page.unmount();

    localStorage.clear();
    localStorage.setItem(app.keys[1], DETAILS);
    page = await mount(App);
    assert.deepEqual(saved(), [], "details without a session");
    await page.unmount();

    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    t.after(() => mock.timers.reset());
    page = await open(90);
    await page.act(async () => mock.timers.tick(60000));
    assert.deepEqual(saved(), app.keys, "still open");
    await page.act(async () => mock.timers.tick(60000));
    assert.deepEqual(saved(), [], "expired while the page was open");
    await page.unmount();
  });
}
