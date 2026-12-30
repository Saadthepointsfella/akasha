import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const here = import.meta.dirname;
const out = path.join(here, "dist");
const chrome = path.join(here, "chrome");
const store = path.resolve(here, "../../node_modules/.pnpm");
const typescriptPackage = fs.readdirSync(store).find((name) => name.startsWith("typescript@"));
if (!typescriptPackage) throw new Error("TYPESCRIPT_NOT_INSTALLED_IN_WORKSPACE");
const tsc = path.join(store, typescriptPackage, "node_modules/typescript/bin/tsc");
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex").toUpperCase();
const UI_BUILD_ID = "akasha.ui.v1";
const packageVersion = JSON.parse(fs.readFileSync(path.resolve(here, "../../package.json"), "utf8")).version;

const expected = {
  "chrome.css": "A9F27ECDE88F49F08917CA2595CEBA1030D38FC45FD496BDF0A819FB4EA68B7B",
  "chrome-markup.html": "A390C8239FD2BA68DE00C0FF787207F6B85FF97159677220A337E08D2FAC1237",
  "chrome-js-header-and-layout.js": "E816C9008724254A2122D81EFA92171366CE6D70C6F081DF34E44B9898D8AB7B",
  "akasha-live-ui.js": "2276F744B492CB82664A25D1FF16CBE8AE2A5F9F4FFEAF418BB3A1E121DA34DE",
};
for (const [name, hash] of Object.entries(expected)) {
  const actual = sha256(fs.readFileSync(path.join(chrome, name)));
  if (actual !== hash) throw new Error(`CHROME_MEMBER_HASH_MISMATCH:${name}:${actual}:${hash}`);
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const compiled = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { cwd: here, encoding: "utf8", windowsHide: true });
if (compiled.stdout) process.stdout.write(compiled.stdout);
if (compiled.stderr) process.stderr.write(compiled.stderr);
if (compiled.status !== 0) process.exit(compiled.status ?? 1);

for (const name of Object.keys(expected)) fs.copyFileSync(path.join(chrome, name), path.join(out, name));

const rendererFiles = {
  "three.min.js": path.join(here, "vendor", "three.min.js"),
  "OrbitControls.js": path.join(here, "vendor", "OrbitControls.js"),
  "flow-layout-v0.js": path.join(here, "src", "flow-layout-v0.js"),
  "calls-vein-layout-v0.js": path.join(here, "src", "calls-vein-layout-v0.js"),
  "calls-vein-renderer-v0.js": path.join(here, "src", "calls-vein-renderer-v0.js"),
  "akasha-map-renderer.v1.js": path.join(here, "src", "akasha-map-renderer.v1.js"),
  "map-unpark-renderer.js": path.join(here, "src", "map-unpark-renderer.js"),
  "map-unpark-bootstrap.js": path.join(here, "src", "map-unpark-bootstrap.js"),
  "details-panel-v1.js": path.join(here, "src", "details-panel-v1.js"),
  "details-panel-v1.css": path.join(here, "src", "details-panel-v1.css"),
  "operation-ui-v1.js": path.join(here, "src", "operation-ui-v1.js"),
  "operation-ui-v1.css": path.join(here, "src", "operation-ui-v1.css"),
  "load-single-flight.js": path.join(here, "src", "load-single-flight.js"),
  "map-integrity-v1.js": path.join(here, "src", "map-integrity-v1.js"),
  "runtime-build-identity.js": path.join(here, "src", "runtime-build-identity.js"),
  "understand-cards-v1.js": path.join(here, "src", "understand-cards-v1.js"),
};
for (const [name, source] of Object.entries(rendererFiles)) fs.copyFileSync(source, path.join(out, name));

const presentationFiles = {
  "startup-hud-port.css": path.join(chrome, "startup-hud-port.css"),
  // EB Garamond, Space Mono and Yatra One (SIL OFL 1.1) and Material Symbols Outlined (Apache 2.0), vendored from Google Fonts
  // so the UI makes no request off its own server. The licences ship beside them; see THIRD_PARTY_NOTICES.md.
  ...Object.fromEntries(fs.readdirSync(path.join(here, "vendor")).filter((name) => /\.woff2$|^akasha-fonts\.css$|-(OFL|LICENSE)\.txt$/.test(name)).sort().map((name) => [name, path.join(here, "vendor", name)])),
};
for (const [name, source] of Object.entries(presentationFiles)) fs.copyFileSync(source, path.join(out, name));

// Content-address every generated renderer reference. The exported chrome fragments remain
// byte-identical; only the build-owned mount prelude and module import seam gain immutable keys.
const assetHash = (name) => sha256(fs.readFileSync(path.join(out, name)));
const rendererModulePath = path.join(out, "map-unpark-renderer.js");
fs.writeFileSync(rendererModulePath, fs.readFileSync(rendererModulePath, "utf8")
  .replace('"./details-panel-v1.js"', `"./details-panel-v1.js?v=${assetHash("details-panel-v1.js")}"`)
  .replace('"./operation-ui-v1.js"', `"./operation-ui-v1.js?v=${assetHash("operation-ui-v1.js")}"`));
const bootstrapPath = path.join(out, "map-unpark-bootstrap.js");
const rewrittenBootstrap = fs.readFileSync(bootstrapPath, "utf8")
  .replace('"./map-unpark-renderer.js"', `"./map-unpark-renderer.js?v=${assetHash("map-unpark-renderer.js")}"`)
  .replace('"./load-single-flight.js"', `"./load-single-flight.js?v=${assetHash("load-single-flight.js")}"`)
  .replace('"./map-integrity-v1.js"', `"./map-integrity-v1.js?v=${assetHash("map-integrity-v1.js")}"`)
  .replace('"./runtime-build-identity.js"', `"./runtime-build-identity.js?v=${assetHash("runtime-build-identity.js")}"`)
  .replace('"./details-panel-v1.js"', `"./details-panel-v1.js?v=${assetHash("details-panel-v1.js")}"`)
  .replace('"./operation-ui-v1.js"', `"./operation-ui-v1.js?v=${assetHash("operation-ui-v1.js")}"`);
fs.writeFileSync(bootstrapPath, rewrittenBootstrap);

const css = fs.readFileSync(path.join(chrome, "chrome.css"));
const detailsCss = Buffer.concat([
  Buffer.from('<style id="ak-details-panel-v1-style">\n'),
  fs.readFileSync(path.join(here, "src", "details-panel-v1.css")),
  Buffer.from('\n'),
  fs.readFileSync(path.join(here, "src", "operation-ui-v1.css")),
  Buffer.from('\n</style>'),
]);
const markup = fs.readFileSync(path.join(chrome, "chrome-markup.html"));
const tail = fs.readFileSync(path.join(chrome, "tail.html"));
const prefix = Buffer.from(`<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta content="width=device-width, initial-scale=1.0" name="viewport">\n<title>Akasha Globe</title>\n<script>document.documentElement.dataset.akashaStartup="loading";document.documentElement.dataset.akashaUiBuild="${UI_BUILD_ID}";</script>\n<link href="akasha-fonts.css?v=${assetHash("akasha-fonts.css")}" rel="stylesheet">\n`);
const bodyOpen = fs.readFileSync(path.join(chrome, "body-open.html"));
const startupHudPort = Buffer.from(`<link href="startup-hud-port.css?v=${assetHash("startup-hud-port.css")}" rel="stylesheet">\n`);
const rendererPrelude = Buffer.from(`<script src="three.min.js?v=${assetHash("three.min.js")}"></script>\n<script src="OrbitControls.js?v=${assetHash("OrbitControls.js")}"></script>\n<script src="flow-layout-v0.js?v=${assetHash("flow-layout-v0.js")}"></script>\n<script src="calls-vein-layout-v0.js?v=${assetHash("calls-vein-layout-v0.js")}"></script>\n<script src="calls-vein-renderer-v0.js?v=${assetHash("calls-vein-renderer-v0.js")}"></script>\n<script src="akasha-map-renderer.v1.js?v=${assetHash("akasha-map-renderer.v1.js")}"></script>\n`);
const rendererBoot = Buffer.from(`<script type="module" src="map-unpark-bootstrap.js?v=${assetHash("map-unpark-bootstrap.js")}"></script>\n`);
const cardsScript = `<script src="understand-cards-v1.js?v=${assetHash("understand-cards-v1.js")}"></script>
`;
const tailWithRenderer = Buffer.from(tail.toString("utf8").replace("</body>", `${rendererBoot}${cardsScript}</body>`));
fs.writeFileSync(path.join(out, "index.html"), Buffer.concat([prefix, css, Buffer.from("\n"), detailsCss, Buffer.from("\n"), startupHudPort, bodyOpen, Buffer.from("\n"), markup, Buffer.from("\n"), rendererPrelude, tailWithRenderer]));

const prelude = Buffer.from("window.$=window.$||function(id){return document.getElementById(id);};\n", "utf8");
const header = fs.readFileSync(path.join(chrome, "chrome-js-header-and-layout.js"));
const seam = fs.readFileSync(path.join(here, "src", "chrome-binding-seam.js"));
fs.writeFileSync(path.join(out, "akasha-ui-mock.js"), Buffer.concat([prelude, header, Buffer.from("\n"), seam]));

const buildManifest = {
  schema: "akasha.chrome_adopt_build.v0",
  uiBuildId: UI_BUILD_ID,
  packageVersion,
  shellMembers: Object.fromEntries(Object.entries(expected).map(([name, hash]) => [name, { sha256: hash, byteIdenticalToExtractedMember: sha256(fs.readFileSync(path.join(out, name))) === hash }])),
  generatedSeam: { servedAs: "akasha-ui-mock.js", reason: "immutable exported tail URL; contents are the v0.2 binding seam, never the reference mock", sha256: sha256(fs.readFileSync(path.join(out, "akasha-ui-mock.js"))) },
  rendererDependenciesShipped: true,
  renderer: {
    authority: "audits/map-renderer-export-v1/akasha-map-renderer.js",
    files: Object.fromEntries(Object.keys(rendererFiles).map((name) => [name, { sha256: sha256(fs.readFileSync(path.join(out, name))) }])),
    callsDefaultVisible: false,
    scaleThreshold: 34,
  },
  presentation: {
    source: "dev/mosaic-v1/chrome/startup-hud-port.css",
    files: Object.fromEntries(Object.keys(presentationFiles).map((name) => [name, { sha256: sha256(fs.readFileSync(path.join(out, name))) }])),
    scope: "canonical startup/chrome presentation and display font",
  },
};
fs.writeFileSync(path.join(out, "chrome-adopt-manifest.json"), `${JSON.stringify(buildManifest, null, 2)}\n`);

const roleFor = (name) => ({
  "index.html": "html/bootstrap",
  "startup-hud-port.css": "startup/chrome",
  "akasha-map-renderer.v1.js": "renderer",
  "map-unpark-renderer.js": "map-wrapper",
  "map-unpark-bootstrap.js": "startup-bootstrap",
  "details-panel-v1.js": "details-panel",
  "operation-ui-v1.js": "operation-ui",
  "akasha-live-ui.js": "thread/live-ui",
  "akasha-ui-mock.js": "chrome/backend-binding",
  "flow-layout-v0.js": "flow-layout",
  "calls-vein-renderer-v0.js": "vein-renderer",
  "yatra-one.woff2": "display-font",
})[name] || "supporting-asset";
const canonicalAssets = fs.readdirSync(out).filter((name) => fs.statSync(path.join(out, name)).isFile()).sort().map((name) => {
  const bytes = fs.readFileSync(path.join(out, name));
  return { path: name, role: roleFor(name), bytes: bytes.length, sha256: sha256(bytes) };
});
const canonicalManifest = {
  schemaVersion: "akasha.canonical_ui_asset_manifest.v1",
  uiBuildId: UI_BUILD_ID,
  packageVersion,
  entrypoint: "index.html",
  assets: canonicalAssets,
};
fs.writeFileSync(path.join(out, "canonical-ui-asset-manifest.json"), `${JSON.stringify(canonicalManifest, null, 2)}\n`);
console.log(`MOSAIC_V1_BUILD=${out.replaceAll("\\", "/")}`);
console.log(JSON.stringify({ ...buildManifest, canonicalAssetManifestSha256: sha256(fs.readFileSync(path.join(out, "canonical-ui-asset-manifest.json"))) }));
