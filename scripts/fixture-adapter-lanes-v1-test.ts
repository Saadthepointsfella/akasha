// A fixture-bound adapter builder never runs in a repo scan, so it is not a lane of one. It used to be recorded
// as "blocked" whenever Prisma, Drizzle, Django or SQLAlchemy was detected, which became a FRAMEWORK_LANE_BLOCKED
// lane and capped every such scan at PARTIAL_READY even when the real Prisma or Django bridge produced the DATA.
// Drizzle has no repo bridge at all, so it must still be a typed gap.
import assert from "node:assert/strict";
import { REPO_CAPABILITIES, repoScanFixtureEvents } from "./repo-capability-registry-v0";
import { chooseRepositoryTerminalState, classifyScanLanes, frameworkFailures, laneDiagnostics } from "./lib/real-repo-scan-policy-v1";

const readyInput = {
  rustPresent: false, typescriptPresent: true, pythonPresent: false,
  rootHasCargoProject: false, rootHasTypeScriptProject: true, rootHasPythonProject: false,
  rustSemanticRequested: false, rustSemanticCompleted: false, typescriptSemanticCompleted: true, pythonLaneCompleted: true,
  calls: { state: "succeeded" as const, byLanguage: { typescript: { provenEdges: 40, callRows: 90 } } },
};
const ran = (capabilityId: string) => ({ capabilityId, status: "ran" as const, reason: "ran", diagnostics: [] as string[] });
const scan = (signals: string[], extra: Array<ReturnType<typeof ran>> = []) => {
  const events = [...repoScanFixtureEvents((signal) => signals.includes(signal)), ...extra];
  const lanes = classifyScanLanes({ ...readyInput, optionalFrameworkFailures: frameworkFailures(events) });
  return { events, lanes, state: chooseRepositoryTerminalState({ lanes, usableSubstrate: true, renderPackProduced: true, provenCallEdges: 40 }) };
};

// 1. Prisma, Django and SQLAlchemy have real repo lanes: their fixture builders are not lanes and do not lower the status.
for (const [signal, bridge] of [["Prisma", "prisma-data-bridge"], ["Django", "django-orm-data-bridge"], ["SQLAlchemy", "sqlalchemy-data-bridge"]] as const) {
  const result = scan([signal], [ran(bridge)]);
  assert.deepEqual(result.lanes.filter((lane) => lane.stack === "framework"), [], `${signal}: no framework lane (got ${JSON.stringify(result.lanes.filter((lane) => lane.stack === "framework"))})`);
  assert.equal(result.state, "READY", `${signal}: a scan whose ${bridge} ran is not capped by the fixture builder`);
  assert.ok(result.events.every((event) => event.status !== "blocked"), `${signal}: no blocked capability`);
  const fixture = result.events.find((event) => event.capabilityId.endsWith("-fixture-adapter") && event.reason.includes(bridge));
  assert.ok(fixture, `${signal}: the fixture builder's event names the lane that carries the surface`);
}

// 2. Drizzle has no repo bridge: a typed gap that keeps the scan below READY.
{
  const result = scan(["Drizzle"]);
  const lane = result.lanes.find((row) => row.stack === "framework");
  assert.equal(lane?.id, "framework:drizzle-data-bridge");
  assert.equal(lane?.code, "DATA_BRIDGE_NOT_IMPLEMENTED");
  assert.equal(result.state, "PARTIAL_READY");
  assert.deepEqual(laneDiagnostics(result.lanes).map((row) => row.code), ["DATA_BRIDGE_NOT_IMPLEMENTED"]);
}

// 3. Nothing detected: nothing blocked, no framework lane.
{
  const result = scan([]);
  assert.equal(result.state, "READY");
  assert.ok(result.events.every((event) => event.status === "skipped"));
}

// 4. Every fixture-bound capability is covered by the rule above.
assert.deepEqual(
  REPO_CAPABILITIES.filter((row) => row.repoSafety === "fixture_bound").map((row) => row.id).sort(),
  repoScanFixtureEvents(() => false).map((event) => event.capabilityId).sort(),
);

console.log("FIXTURE_ADAPTER_LANES_V1_PASS");
