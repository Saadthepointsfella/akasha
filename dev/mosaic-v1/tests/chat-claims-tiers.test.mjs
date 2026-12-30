// How the map chat tiers an answer, through the shipped binding seam: a guess never rides inside a PROVEN claim,
// sentences stay in the order the agent wrote them, and the answer says what it was built from.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, "..", "src", "chrome-binding-seam.js"), "utf8");
const noop = () => {};
const element = () => ({ addEventListener: noop, appendChild: noop, setAttribute: noop, querySelector: () => null, querySelectorAll: () => [], classList: { add: noop, remove: noop, toggle: noop }, style: {} });
const window = { addEventListener: noop, removeEventListener: noop, location: { search: "", href: "http://127.0.0.1/" }, setTimeout, clearTimeout };
window.document = { addEventListener: noop, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: element, readyState: "loading", body: element(), documentElement: element() };
vm.runInNewContext(source, { window, document: window.document, console, setTimeout, clearTimeout, MutationObserver: class { observe() {} }, fetch: () => Promise.reject(new Error("no network")), EventSource: class {} });
// Rows come from another realm; plain JSON compares by value.
const claimsFor = (...args) => JSON.parse(JSON.stringify(window.AkashaChatClaims.claimsFor(...args)));
const ref = "understand/v1/graph.json";
const cardWarrant = { provenSpans: [], abstentions: ["external_callee", "unresolved_dynamic_dispatch"], verbCalls: 0, cards: 1 };
const raw = (text) => text; // the "output" event carries the answer text

// The answer measured on documenso (bench/chat-cost/after.json): an inference inside a PROVEN claim.
const measured = [
  `This file defines one function, \`getEnvelopeById\`, which loads an \`Envelope\` record by its id (\`PROVEN evidenceRef:${ref}\`, at packages/lib/server-only/envelope/get-envelope-by-id.ts:31).`,
  "",
  `It calls three helpers in \`packages/lib/utils/envelope.ts\` and two in \`packages/lib/server-only/team/get-team.ts\`, so it most likely checks team access while loading the envelope (\`PROVEN evidenceRef:${ref}\`). The access-check part is a guess from those links, not something the card shows.`,
  "",
  `Akasha couldn't follow every call: 5 go into dependencies or the standard library (\`TYPED_UNKNOWN(external_callee)\`).`,
  "",
  "From the stored card only.",
].join("\n");

test("a guess inside a PROVEN claim becomes its own AGENT_INFERENCE row", () => {
  const rows = claimsFor(raw(measured), [{ kind: "evidence_ref_only", evidenceRefId: ref }], cardWarrant, { answerSource: "card_only", card: { ref: "packages/lib/server-only/envelope/get-envelope-by-id.ts" } });
  for (const row of rows.filter((r) => r.badge === "PROVEN")) assert.doesNotMatch(row.text, /most likely|guess|suggests|probably/i, `PROVEN row carries an inference: ${row.text}`);
  const split = rows.filter((r) => r.badge === "AGENT_INFERENCE" && /most likely checks team access/.test(r.text));
  assert.equal(split.length, 1, "the team-access guess is its own inference row");
  assert.match(split[0].reason, /Split out of a proven claim/);
  assert.ok(rows.some((r) => r.badge === "PROVEN" && /It calls three helpers/.test(r.text)), "the proven part of that claim stays PROVEN");
});

test("the answer leads with what it was built from; the agent's card-only sentence is not a claim", () => {
  const rows = claimsFor(raw(measured), [], cardWarrant, { answerSource: "card_only", card: { ref: "a.ts" } });
  assert.equal(rows[0].badge, "SOURCE");
  assert.match(rows[0].text, /stored card only; no tools were called/);
  assert.ok(!rows.some((r) => /From the stored card only/.test(r.text)));
  const tail = claimsFor(raw("Ask for the callers. From the stored card only."), [], cardWarrant, { answerSource: "card_only" });
  assert.ok(!tail.some((r) => /From the stored card only/.test(r.text)), "the sentence is dropped even when appended to another");
  assert.equal(claimsFor(raw("x PROVEN evidenceRef:a"), [], { verbCalls: 1 }, { answerSource: "card_and_tools" })[0].text, "Built from akasha's stored card plus tool calls.");
  assert.ok(!claimsFor(raw("x"), [], {}, {}).some((r) => r.badge === "SOURCE"), "no source row without the backend's answerSource");
});

test("uncited sentences keep their place", () => {
  const rows = claimsFor(raw(["This is the envelope lookup.", `It has 70 callers. PROVEN evidenceRef:${ref}`, "Ask for the full list."].join("\n")), [], cardWarrant, null);
  assert.deepEqual(rows.map((r) => r.badge), ["AGENT_INFERENCE", "PROVEN", "AGENT_INFERENCE"]);
  assert.equal(rows[0].text, "This is the envelope lookup.");
});

test("a PROVEN claim without inference is untouched, and a card abstention reason renders TYPED_UNKNOWN", () => {
  const rows = claimsFor(raw(`70 files call it. PROVEN evidenceRef:${ref}\n1 call is unresolved. TYPED_UNKNOWN(unresolved_dynamic_dispatch)`), [], cardWarrant, null);
  assert.deepEqual(rows.map((r) => r.badge), ["PROVEN", "TYPED_UNKNOWN"]);
});

test("one badge at the end of a paragraph covers every sentence in it", () => {
  const rows = claimsFor(raw(`70 files call it directly. The card leaves out the other 68. PROVEN evidenceRef:${ref}
It calls two helpers. That suggests an access check. PROVEN evidenceRef:${ref}`), [], cardWarrant, null);
  assert.deepEqual(rows.map((r) => [r.badge, r.text]), [
    ["PROVEN", "70 files call it directly. The card leaves out the other 68."],
    ["PROVEN", "It calls two helpers."],
    ["AGENT_INFERENCE", "That suggests an access check."],
  ]);
});

test("a badge before a full stop keeps the full stop, so a proven fact is not fused with the guess after it", () => {
  const rows = claimsFor(raw("It calls `utils/envelope.ts` and touches the `Envelope` model `PROVEN evidenceRef:understand/v1/graph.json`. Judging by those names, it probably checks team access."), [], cardWarrant, null);
  assert.deepEqual(rows.map((r) => [r.badge, r.text]), [
    ["PROVEN", "It calls utils/envelope.ts and touches the Envelope model."],
    ["AGENT_INFERENCE", "Judging by those names, it probably checks team access."],
  ]);
});

test("a guess joined by \", which\" is split off and the proven part keeps its tier", () => {
  const rows = claimsFor(raw(`It calls helpers in utils/envelope.ts and get-team.ts, which suggests it checks team access. PROVEN evidenceRef:${ref}`), [], cardWarrant, null);
  assert.deepEqual(rows.map((r) => [r.badge, r.text]), [
    ["PROVEN", "It calls helpers in utils/envelope.ts and get-team.ts."],
    ["AGENT_INFERENCE", "Suggests it checks team access."],
  ]);
});

test("a badge on its own line attaches to the claim above it, never an empty row", () => {
  const rows = claimsFor(raw(`Counting indirect callers, 809 files depend on it.\nPROVEN evidenceRef:${ref}`), [], { ...cardWarrant, verbCalls: 1 }, null);
  assert.deepEqual(rows.map((r) => [r.badge, r.text]), [["PROVEN", "Counting indirect callers, 809 files depend on it."]]);
});

// getBackends through the shipped seam, with /api/backends stubbed: the backend the chat posts to and the one the
// label names are the same, claude when it is available, else the first available backend.
async function backendsFor(rows) {
  const win = { ...window, document: window.document };
  const fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ backends: rows }) });
  vm.runInNewContext(source, { window: win, document: win.document, console, setTimeout: () => 0, clearTimeout, MutationObserver: class { observe() {} }, fetch, EventSource: class {} });
  const result = await win.AkashaApi.getBackends();
  return { active: result.active, posts: win.AkashaApi.__activeBackend };
}
const row = (id, available) => ({ id, available, state: available ? "available" : "not_installed" });
test("the chat runs on claude when it is available, and the label names the backend it runs on", async () => {
  assert.deepEqual(await backendsFor([row("codex", true), row("claude", true)]), { active: "claude", posts: "claude" });
  assert.deepEqual(await backendsFor([row("codex", true), row("claude", false)]), { active: "codex", posts: "codex" });
  assert.deepEqual(await backendsFor([row("codex", false), row("claude", true)]), { active: "claude", posts: "claude" });
  assert.deepEqual(await backendsFor([row("codex", false), row("claude", false)]), { active: null, posts: null });
});
