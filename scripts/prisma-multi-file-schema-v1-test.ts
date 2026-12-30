// A Prisma schema is the set of .prisma files that form it, not one file named schema.prisma. Two layouts
// lost models: a prisma/schema/ folder with no schema.prisma (kun-touchgal-next keeps only the datasource in
// prisma/schema/schema.prisma; every model lives in a sibling file), and schema.prisma with sibling .prisma
// files (papermark). Detection, inventory, call-site dispatch and the evidence census must all see every
// model, and the expectation check must not pass a schema that was only partly read.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectRepoSurfaces } from "./repo-detection-v0";
import type { ResolvedRepoInput } from "./repo-source-resolver-v0";
import { discoverDataInventoryFromPrisma } from "./repo-prisma-inventory-discovery-v0";
import { runRepoPrismaDispatch } from "./repo-prisma-dispatch-v0";
import { takeEvidenceCensus } from "./lib/scan-evidence-census-v1";
import { checkScanExpectations, type EvidenceCensus, type ProducedEvidence } from "./lib/scan-expectations-v1";

function fixtureRepo(slug: string): { root: string; write: (rel: string, text: string) => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `akasha-prisma-multi-${slug}-`));
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  return { root, write };
}
const resolvedFor = (root: string, slug: string) => ({ sourceKind: "local", workingTreePath: root, originalInput: root, safeRepoSlug: slug, checkoutMode: "existing_local", allowNetwork: false, installMode: "none" } as unknown as ResolvedRepoInput);
const DATASOURCE = "datasource db {\n  provider = \"postgresql\"\n  url = env(\"DATABASE_URL\")\n}\n";
const CALLS = [
  "import { PrismaClient } from \"@prisma/client\";",
  "const prisma = new PrismaClient();",
  "export async function run() {",
  "  await prisma.user.findMany();",
  "  await prisma.post.create({ data: {} });",
  "}",
  "",
].join("\n");

// 1) prisma/schema/ folder, no schema.prisma; models split across files, a relation crossing files.
{
  const repo = fixtureRepo("folder");
  repo.write("package.json", JSON.stringify({ name: "folder", dependencies: { "@prisma/client": "^6.0.0" } }));
  repo.write("prisma/schema/main.prisma", `${DATASOURCE}generator client {\n  provider = "prisma-client-js"\n}\n`);
  repo.write("prisma/schema/user.prisma", "model User {\n  id Int @id\n  email String\n  posts Post[]\n}\n");
  repo.write("prisma/schema/post.prisma", "model Post {\n  id Int @id\n  authorId Int\n  author User @relation(fields: [authorId], references: [id])\n  @@map(\"posts\")\n}\n");
  repo.write("src/db.ts", CALLS);

  const detection = detectRepoSurfaces(resolvedFor(repo.root, "folder"));
  const schemaSignal = detection.detections.find((row) => row.name === "Prisma schema");
  assert.ok(schemaSignal, "a prisma/schema/ folder with no schema.prisma is detected as a Prisma schema");
  assert.ok(detection.detections.find((row) => row.name === "Prisma"), "the Prisma data bridge is detected");

  const inventory = discoverDataInventoryFromPrisma(repo.root);
  assert.deepEqual(inventory.objects.map((row) => row.qualified_name).sort(), ["public.User", "public.posts"], "every model in the folder is inventoried");
  const posts = inventory.unknowns.find((row) => row.source.startsWith("prisma/schema/user.prisma:"));
  assert.equal(posts?.reason, "prisma_relation_field_not_column", "a field typed with a model from another file of the same schema is a relation, not a list column");

  const dispatch = runRepoPrismaDispatch({ repoRoot: repo.root, dataObjects: inventory.objects as any, outputRoot: path.join(repo.root, "out"), planEntryId: "plan:prisma", evidenceRefs: [] });
  assert.deepEqual(dispatch.rays.map((ray) => ray.target_qualified_name).sort(), ["public.User", "public.posts"], "call sites resolve against models from every schema file");

  const census = takeEvidenceCensus(repo.root);
  const prismaMarkers = census.markers.filter((marker) => marker.family === "prisma").map((marker) => [marker.path, marker.models]);
  assert.deepEqual(prismaMarkers.sort(), [["prisma/schema/main.prisma", 0], ["prisma/schema/post.prisma", 1], ["prisma/schema/user.prisma", 1]], "the census counts the models each schema file declares");
  fs.rmSync(repo.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 2) schema.prisma with sibling files. A sibling that declares its own datasource is a separate, standalone
//    schema (invoicerr keeps a dated snapshot next to the live one) and is not part of this schema.
{
  const repo = fixtureRepo("siblings");
  repo.write("prisma/schema.prisma", `${DATASOURCE}model User {\n  id Int @id\n}\n`);
  repo.write("prisma/post.prisma", "model Post {\n  id Int @id\n}\n");
  repo.write("prisma/schema-v1.prisma", `${DATASOURCE}model Legacy {\n  id Int @id\n}\n`);
  repo.write("examples/import/abby.prisma", `${DATASOURCE}model Abby {\n  id Int @id\n}\n`);
  repo.write("src/db.ts", CALLS);

  const inventory = discoverDataInventoryFromPrisma(repo.root);
  assert.deepEqual(inventory.objects.map((row) => row.qualified_name).sort(), ["public.Post", "public.User"], "sibling models are inventoried; standalone schemas are not");
  const dispatch = runRepoPrismaDispatch({ repoRoot: repo.root, dataObjects: inventory.objects as any, outputRoot: path.join(repo.root, "out"), planEntryId: "plan:prisma", evidenceRefs: [] });
  assert.equal(dispatch.rays.length, 2, `both call sites resolve (got ${dispatch.rays.length})`);

  const census = takeEvidenceCensus(repo.root);
  const prismaMarkers = census.markers.filter((marker) => marker.family === "prisma").map((marker) => [marker.path, marker.models]);
  assert.deepEqual(prismaMarkers.sort(), [["prisma/post.prisma", 1], ["prisma/schema.prisma", 1]], "the census marks the schema's files, not standalone schemas");
  fs.rmSync(repo.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// 3) A schema read only in part is a typed gap, even though some DATA came from its folder.
{
  const zero = { typescript: 0, python: 0, rust: 0 };
  const census: EvidenceCensus = {
    schemaVersion: "akasha.evidence_census.v1", source: "git-ls-files", trackedFiles: 3, trackedBytes: 100, sourceBytes: 0,
    sourceFiles: { ...zero }, sourcePaths: { typescript: [], python: [], rust: [] },
    markers: [
      { family: "prisma", path: "prisma/schema.prisma", root: "prisma", detail: null, models: 2 },
      { family: "prisma", path: "prisma/post.prisma", root: "prisma", detail: null, models: 3 },
    ],
  };
  const produced = (schemaModelsByFile: Record<string, number>): ProducedEvidence => ({
    indexedFiles: { ...zero }, indexedPaths: { typescript: [], python: [], rust: [] }, provenCallEdges: { ...zero },
    dataObjectFiles: ["prisma/schema.prisma", "prisma/schema.prisma"], dataRaysByFamily: { prisma: 4 }, lanes: [], requestedLanes: [], schemaModelsByFile,
  });
  const partial = checkScanExpectations(census, produced({ "prisma/schema.prisma": 2 }));
  assert.equal(partial.attribute, "gap:EXPECT_DATA_MODELS_NOT_INVENTORIED", JSON.stringify(partial.diagnostics));
  const gap: any = partial.diagnostics[0];
  assert.deepEqual(gap.evidence, { family: "prisma", declaredModels: 5, inventoriedModels: 2, files: [{ path: "prisma/post.prisma", declared: 3, inventoried: 0 }] });
  assert.match(gap.message, /3 of 5 Prisma models/);

  const whole = checkScanExpectations(census, produced({ "prisma/schema.prisma": 2, "prisma/post.prisma": 3 }));
  assert.equal(whole.attribute, "ok", JSON.stringify(whole.diagnostics));
}

console.log("PRISMA_MULTI_FILE_SCHEMA_V1_PASS");
