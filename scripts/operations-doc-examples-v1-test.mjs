//   node scripts/operations-doc-examples-v1-test.mjs           fail if the doc differs
//   node scripts/operations-doc-examples-v1-test.mjs --write   rewrite the generated section
// Needs `node scripts/build-akasha-cli-bundles-v0.mjs` first.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const cli = path.join(root, "dist", "akasha-cli-v0.cjs");
const docPath = path.join(root, "docs", "OPERATIONS.md");
const BEGIN = "<!-- BEGIN GENERATED: scripts/operations-doc-examples-v1-test.mjs --write -->";
const END = "<!-- END GENERATED -->";
const write = process.argv.includes("--write");
assert.ok(fs.existsSync(cli), "dist/akasha-cli-v0.cjs is missing; run node scripts/build-akasha-cli-bundles-v0.mjs");

const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-ops-doc-"));
const env = { ...process.env, AKASHA_LEGACY_EDITS: "1", AKASHA_STATE_ROOT: stateRoot };
let repo = null;
let calls = 0;

function akasha(args, { cwd = repo, allowFail = false } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  let value;
  try { value = JSON.parse(result.stdout); } catch { value = null; }
  if (process.env.AKASHA_DOC_DEBUG) fs.writeFileSync(path.join(process.env.AKASHA_DOC_DEBUG, `${String(++calls).padStart(2, "0")}-${args.slice(0, 2).join("-")}.json`), String(result.stdout));
  if (!allowFail && (result.status !== 0 || !value)) throw new Error(`akasha ${args.join(" ")} failed (${result.status}): ${String(result.stdout).slice(0, 2000)} ${String(result.stderr).slice(0, 2000)}`);
  return value;
}
function git(args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trimEnd();
}
function inputFile(name, value) { fs.writeFileSync(path.join(path.dirname(repo), name), JSON.stringify(value, null, 2) + "\n"); return `../${name}`; }
const fence = (lang, body) => ["```" + lang, typeof body === "string" ? body : JSON.stringify(body, null, 2), "```"].join("\n");
function changedLines(files) {
  return git(["diff", "-U0", "--", ...files]).split("\n").filter((line) => /^(?:\+\+\+ |[-+](?!--))/.test(line)).join("\n");
}

function previewFields(preview) {
  assert.equal(preview.status, "READY", JSON.stringify(preview).slice(0, 1000));
  const s = preview.summary;
  return { status: preview.status, operation: preview.operation, planId: "<planId>",
    semanticClosure: preview.semanticClosure.state,
    summary: { mustChange: s.mustChange, doNotTouch: s.doNotTouch, unknown: s.unknown, affectedFiles: s.affectedFiles, rawRecipes: s.rawRecipes },
    affectedFiles: preview.affectedFiles };
}
function executeFields(receipt) {
  assert.equal(receipt.status, "VERIFIED", JSON.stringify(receipt).slice(0, 1000));
  return { status: receipt.status, receiptId: "<receiptId>", filesModified: receipt.filesModified, filesCreated: receipt.filesCreated,
    filesDeleted: receipt.filesDeleted, filesRelocated: receipt.filesRelocated, validation: receipt.validationResult?.status };
}
function verifyFields(verified) {
  assert.equal(verified.status, "VERIFIED");
  return { status: verified.status, receiptId: "<receiptId>", receiptShaValid: verified.receiptShaValid };
}

function core4(title, file, intent, prose) {
  const input = inputFile(file, intent);
  const preview = akasha(["preview", "--input", input, "--json"]);
  const receipt = akasha(["execute", "--id", preview.planId, "--json"]);
  const verified = akasha(["verify", "--id", receipt.receiptId, "--json"]);
  const changed = changedLines(receipt.filesModified);
  return [`### ${title}`, "", prose, "", "Save this as `~/.akasha/demo/" + file + "`, next to the repository:", "", fence("json", intent), "",
    "Preview it. Preview writes the plan under `~/.akasha` and does not change the repository.", "",
    fence("sh", `akasha preview --input ../${file} --json`), "", "Key fields of the output:", "", fence("json", previewFields(preview)), "",
    "Check the plan. Then apply it with the `planId` that preview printed:", "",
    fence("sh", "akasha execute --id <planId> --json"), "", fence("json", executeFields(receipt)), "",
    "Check the receipt with the `receiptId` that execute printed:", "",
    fence("sh", "akasha verify --id <receiptId> --json"), "", fence("json", verifyFields(verified)), "",
    "The edited lines, from `git diff -U0`:", "", fence("diff", changed), ""].join("\n");
}

function customExample(manifest) {
  const queries = { typescriptTarget: manifest.publicIntents.f2.typescript.target, pythonTarget: manifest.publicIntents.f2.python.target, rustTarget: manifest.publicIntents.f2.rust.target };
  const params = {}; const shownParams = {};
  for (const [name, target] of Object.entries(queries)) {
    const resolved = akasha(["resolve-target", "--input", inputFile("target.json", { target }), "--json"]);
    assert.equal(resolved.status, "TARGET_RESOLVED");
    params[name] = { type: "CANONICAL_TARGET", value: resolved.target };
    shownParams[name] = { type: "CANONICAL_TARGET", value: { kind: "SYMBOL", targetRef: `<targetRef of ${target.path}>` } };
  }
  const resolveShown = { status: "TARGET_RESOLVED", targetRef: "<targetRef>", target: { kind: "SYMBOL", targetRef: "<targetRef>" } };
  const preview = akasha(["custom", "preview", manifest.customOperation, "--params", inputFile("params.json", params), "--json"]);
  assert.ok(preview.patchPlanId, JSON.stringify(preview).slice(0, 1500));
  const receipt = akasha(["custom", "execute", preview.patchPlanId, "--json"]);
  const verified = akasha(["custom", "verify", receipt.receiptId, "--json"]);
  assert.equal(verified.status, "VERIFIED", JSON.stringify(verified).slice(0, 1000));
  const changed = changedLines(receipt.filesModified);
  assert.equal(preview.aggregateStatus, "READY");
  const s = preview.summary;
  const shownPreview = { aggregateStatus: preview.aggregateStatus, patchPlanId: "<patchPlanId>",
    steps: preview.customSteps.map((step) => ({ language: step.language, operation: step.operation })),
    summary: { mustChange: s.mustChange, doNotTouch: s.doNotTouch, unknown: s.unknown, alreadyCompliant: s.alreadyCompliant, affectedFiles: s.affectedFiles, rawRecipes: s.rawRecipes } };
  const shownReceipt = { status: receipt.status, receiptId: "<receiptId>", filesModified: receipt.filesModified, validation: receipt.validationResult?.status };
  return ["### Run a saved Custom Operation", "",
    `\`akasha demo start\` saves the demo's \`${manifest.customOperation}\` operation. It applies the Migrate Calls change to \`emit\` in TypeScript, Python, and Rust as one plan. This example touches the same files as the Migrate Calls example, so reset the demo first:`, "",
    fence("sh", ["akasha demo reset all", "cd ~/.akasha/demo/akasha-v1-demo"].join("\n")), "",
    "The reset recreates the repository directory, so `cd` into it again.", "",
    "A Custom Operation takes resolved targets, not file queries. Resolve each target. For TypeScript, save this as `~/.akasha/demo/target.json`:", "",
    fence("json", { target: queries.typescriptTarget }), "", fence("sh", "akasha resolve-target --input ../target.json --json"), "", fence("json", resolveShown), "",
    "Repeat for the Python and Rust targets from the `publicIntents.f2` entries in `demo-manifest.json`. Put the three `targetRef` values in `~/.akasha/demo/params.json`:", "",
    fence("json", shownParams), "", "Preview, execute, and verify:", "",
    fence("sh", `akasha custom preview ${manifest.customOperation} --params ../params.json --json`), "", fence("json", shownPreview), "",
    fence("sh", "akasha custom execute <patchPlanId> --json"), "", fence("json", shownReceipt), "",
    fence("sh", "akasha custom verify <receiptId> --json"), "", fence("json", verifyFields(verified)), "",
    "The edited lines, from `git diff -U0`:", "", fence("diff", changed), ""].join("\n");
}

try {
  const started = akasha(["demo", "start", "--no-open", "--json"], { cwd: stateRoot });
  assert.equal(started.status, "READY");
  repo = started.repository;
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, "demo-manifest.json"), "utf8"));

  for (const [operation, byLanguage] of Object.entries(manifest.publicIntents)) for (const [language, intent] of Object.entries(byLanguage)) {
    const preview = akasha(["preview", "--input", inputFile("intent.json", intent), "--json"], { allowFail: true });
    assert.equal(preview?.status, "READY", `publicIntents.${operation}.${language}: ${JSON.stringify(preview).slice(0, 600)}`);
  }

  const intents = manifest.publicIntents;
  const sections = [
    core4("Rename a method (`RENAME_SYMBOL`)", "rename.json", intents.rename.typescript,
      "Rename `PaymentProcessor.process` to `execute`. The interface method, both implementations, and the two calls in `checkout.ts` change. `ImagePipeline.process` in `lookalike.ts` does not."),
    core4("Move a symbol to another file (`MOVE_SYMBOL_OR_FILE`)", "move.json", intents.move.typescript,
      "Move `AuditService` from `legacy_service.ts` to `audit_service.ts`. Imports and the re-export follow it. An import of a different `legacy_service` stays."),
    core4("Add a parameter (`CHANGE_CONTRACT_OR_SIGNATURE`)", "contract.json", intents.contract.typescript,
      "Insert `ctx: RequestContext` as the first parameter of `PaymentGateway.charge`, and `ctx` as the first argument at each call. `UnrelatedCounter.charge` does not change. The other delta kinds are `REMOVE_PARAMETER`, `REORDER_PARAMETERS`, `CHANGE_PARAMETER_TYPE`, and `CHANGE_RETURN_TYPE`."),
    core4("Migrate a call pattern (`API_CALL_PATTERN_MIGRATION`)", "migrate.json", intents.f2.typescript,
      "Swap the two arguments of every `emit(eventName, payload)` call. A call that already uses the new order and `logger.emit` stay unchanged. The other migration kinds are `WRAP_POSITIONAL_2_OBJECT` and `RECEIVER_TO_ARGUMENT_1`."),
  ];
  const reset = akasha(["demo", "reset", "all", "--json"], { cwd: stateRoot });
  assert.equal(reset.status, "READY");
  repo = reset.repository;
  sections.push(customExample(manifest));

  const generated = [BEGIN, "", ...sections, END].join("\n");
  const doc = fs.readFileSync(docPath, "utf8").replace(/\r\n/g, "\n");
  const start = doc.indexOf(BEGIN); const end = doc.indexOf(END);
  assert.ok(start >= 0 && end > start, `docs/OPERATIONS.md needs the ${BEGIN} and ${END} markers`);
  const next = doc.slice(0, start) + generated + doc.slice(end + END.length);
  if (write) { fs.writeFileSync(docPath, next); console.log("OPERATIONS_DOC_EXAMPLES_WRITTEN"); }
  else if (next !== doc) { console.error("docs/OPERATIONS.md examples differ from the CLI. Run: node scripts/operations-doc-examples-v1-test.mjs --write"); process.exitCode = 1; }
  else console.log("OPERATIONS_DOC_EXAMPLES_PASS");
} finally {
  if (!process.env.AKASHA_KEEP_DOC_STATE) fs.rmSync(stateRoot, { recursive: true, force: true, maxRetries: 5 });
  else console.error(`state kept at ${stateRoot}`);
}
