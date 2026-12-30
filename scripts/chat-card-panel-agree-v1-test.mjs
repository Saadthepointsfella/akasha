#!/usr/bin/env node
// The chat and the details panel give one number for "files that call this one", on every file tile of a scan.
//   node scripts/chat-card-panel-agree-v1-test.mjs --run <runRoot>
// Panel: the render pack tile's incoming_degree (distinct other files with a CALLS edge in; a file calling itself
// does not count). Chat: the calledFrom of the card the chat hands over for that tile. A tile the understanding graph
// does not hold gets no card, so the chat states no count for it; those are counted, never compared.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const runRoot = argv[argv.indexOf("--run") + 1];
if (!argv.includes("--run") || !runRoot) { console.error("CARD_PANEL_RUN_REQUIRED: --run <runRoot>"); process.exit(2); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.AKASHA_DIST_DIR = path.join(root, "dist");
const backend = createRequire(import.meta.url)(path.join(root, "dist", "akasha-ui-backend-v0.cjs"));

const tiles = fs.readFileSync(path.join(runRoot, "render-pack", "v1", "render_file_tiles.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const disagree = []; let compared = 0, noCard = 0;
for (const tile of tiles) {
  const file = tile.repo_relative_path;
  const card = backend.chatTurnCard(runRoot, { id: tile.file_id, kind: "file", label: file, file });
  if (card.source === "none") { noCard++; continue; }
  compared++;
  if (card.calledFrom !== Number(tile.incoming_degree)) disagree.push({ file, panel: Number(tile.incoming_degree), card: card.calledFrom ?? null });
}
console.log(JSON.stringify({ tiles: tiles.length, compared, noCard, disagree: disagree.length, examples: disagree.slice(0, 10) }));
if (!compared) { console.error("CARD_PANEL_NOTHING_COMPARED: no tile has a card"); process.exit(1); }
if (disagree.length) { console.error(`CARD_PANEL_COUNT_MISMATCH: ${disagree.length} file(s) where the chat's card and the details panel give different caller counts`); process.exit(1); }
console.log("chat-card-panel-agree-v1-test: PASS");
