// Dogfood hang-guard wedge fixture: a real, killable child that emits a heartbeat then enters a
// synchronous infinite loop (a same-process JS timeout could NOT escape this). The dogfood scan's
// parent timeout must kill this child and mark the run timed_out without promoting current.json.

import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2).filter((a) => a !== "--");
const i = argv.indexOf("--breadcrumb");
const breadcrumb = i >= 0 ? argv[i + 1] : "";
if (breadcrumb) {
  fs.mkdirSync(path.dirname(breadcrumb), { recursive: true });
  fs.appendFileSync(breadcrumb, `${JSON.stringify({ phase: "dogfood_wedge_fixture", event: "enter", ts: new Date().toISOString() })}\n`, "utf8");
  fs.appendFileSync(breadcrumb, `${JSON.stringify({ phase: "dogfood_wedge_fixture", event: "heartbeat", ts: new Date().toISOString() })}\n`, "utf8");
}
// Synchronous, unkillable-from-inside infinite loop. Only an OS-level kill (parent timeout) stops it.
// eslint-disable-next-line no-constant-condition
while (true) { /* wedge */ }
