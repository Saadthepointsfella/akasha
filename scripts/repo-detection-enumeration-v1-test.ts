// Detection must see the whole repo: every path is enumerated (no file-count or depth cap), content
// reads are capped but ordered so likely model/schema files come first, and manifest-based detectors
// read every enumerated manifest, not only the repo root. Regression for cal.com, where a 4000-file
// readdir-order cap hid packages/prisma/schema.prisma and the map showed 0 DATA.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectRepoSurfaces } from "./repo-detection-v0";
import type { ResolvedRepoInput } from "./repo-source-resolver-v0";

function fixtureRepo(slug: string): { root: string; write: (rel: string, text: string) => void; detect: () => ReturnType<typeof detectRepoSurfaces> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `akasha-detect-enum-${slug}-`));
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const resolved = { sourceKind: "local", workingTreePath: root, originalInput: root, safeRepoSlug: slug, checkoutMode: "existing_local", allowNetwork: false, installMode: "none" } as unknown as ResolvedRepoInput;
  return { root, write, detect: () => detectRepoSurfaces(resolved) };
}

const signal = (detection: ReturnType<typeof detectRepoSurfaces>, name: string) => detection.detections.find((row) => row.name === name);

// 1) Workspace monorepo: thousands of files enumerate before the schema, manifests live only in packages.
{
  const repo = fixtureRepo("monorepo");
  repo.write("package.json", JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*", "apps/*"] }));
  for (let i = 0; i < 4300; i += 1) repo.write(`aaa-generated/file-${String(i).padStart(5, "0")}.ts`, "export {};\n");
  repo.write("packages/prisma/schema.prisma", "model Booking { id Int @id }\n");
  repo.write("packages/db/package.json", JSON.stringify({ name: "db", dependencies: { "drizzle-orm": "^0.30.0" } }));
  for (let i = 0; i < 70; i += 1) repo.write(`packages/ws-${String(i).padStart(3, "0")}/package.json`, JSON.stringify({ name: `ws-${i}` }));
  repo.write("packages/zz-supa/package.json", JSON.stringify({ name: "supa", dependencies: { "@supabase/supabase-js": "^2.0.0" } }));
  repo.write("a/b/c/d/e/f/g/h/i/j/k/migrations/0001_init.sql", "CREATE TABLE deep_table (id int);\n");
  repo.write("backend/pyproject.toml", "[project]\nname = \"backend\"\ndependencies = [\"Django>=4.2\"]\n");
  repo.write("backend/manage.py", "import os\nos.environ.setdefault(\"DJANGO_SETTINGS_MODULE\", \"backend.settings\")\n");
  repo.write("services/api/requirements-base.txt", "SQLAlchemy==2.0.0\n");
  repo.write("crates/store/Cargo.toml", "[package]\nname = \"store\"\n\n[dependencies]\nsqlx = \"0.7\"\n");
  repo.write("crates/store/src/lib.rs", "pub fn noop() {}\n");

  const detection = repo.detect();
  assert.equal(detection.enumeration.fileCapHit, false, "path enumeration is not capped by file count");
  assert.equal(detection.enumeration.depthCapHit, false, "path enumeration is not capped by depth");
  assert.ok(detection.enumeration.filesEnumerated >= 4300, `every path is enumerated (got ${detection.enumeration.filesEnumerated})`);
  assert.ok(signal(detection, "Prisma schema")?.matchedFiles.includes("packages/prisma/schema.prisma"), "Prisma schema past the old 4000-file cap is detected");
  assert.ok(signal(detection, "Prisma"), "Prisma data bridge is detected");
  assert.ok(signal(detection, "Raw SQL files")?.matchedFiles.some((file) => file.endsWith("0001_init.sql")), "SQL below the old depth cap is detected");
  const drizzle = signal(detection, "Drizzle");
  assert.ok(drizzle, "Drizzle declared only in a workspace package.json is detected");
  assert.ok(drizzle.matchedFiles.includes("packages/db/package.json"), "Drizzle evidence names the workspace manifest");
  assert.ok(signal(detection, "Supabase JS")?.matchedFiles.includes("packages/zz-supa/package.json"), "Supabase beyond the first 64 package.json files is detected");
  const django = signal(detection, "Django");
  assert.ok(django, "Django declared in a nested pyproject.toml is detected");
  assert.equal(django.matchedDependency, "django", "Django is detected from the nested manifest dependency");
  assert.equal(django.confidence, "high");
  assert.ok(django.matchedFiles.includes("backend/manage.py"), "nested manage.py is reported");
  assert.equal(signal(detection, "SQLAlchemy")?.matchedDependency, "sqlalchemy", "SQLAlchemy in a nested requirements-*.txt is detected");
  assert.ok(signal(detection, "Rust"), "Rust language is detected from a nested Cargo.toml");
  assert.ok(signal(detection, "Rust SQLx")?.matchedFiles.includes("crates/store/Cargo.toml"), "SQLx in a nested Cargo.toml is detected");
  const drizzleScope = detection.detectionScopes?.find((scope) => scope.adapter === "drizzle");
  assert.ok(drizzleScope && drizzleScope.scopeCompleteness === "complete", "Drizzle detection scope is complete (workspace-aware)");
  fs.rmSync(repo.root, { recursive: true, force: true });
}

// 2) Content reads are capped, but model/schema files are read before unrelated source.
{
  const repo = fixtureRepo("content-order");
  for (let i = 0; i < 1700; i += 1) repo.write(`aaa/mod_${String(i).padStart(5, "0")}.py`, "VALUE = 1\n");
  repo.write("zzz/core/models.py", "from sqlalchemy.orm import DeclarativeBase\nclass Base(DeclarativeBase):\n    pass\n");
  for (let i = 0; i < 1700; i += 1) repo.write(`aaa/src/mod_${String(i).padStart(5, "0")}.rs`, "pub fn f() {}\n");
  repo.write("zzz/src/schema.rs", "diesel::table! {\n    users (id) {\n        id -> Int4,\n    }\n}\n");
  const detection = repo.detect();
  assert.ok(signal(detection, "SQLAlchemy")?.matchedFiles.includes("zzz/core/models.py"), "a models.py after 1500 unrelated .py files is still read");
  assert.ok(signal(detection, "Rust Diesel")?.matchedFiles.includes("zzz/src/schema.rs"), "a schema.rs after 1500 unrelated .rs files is still read");
  fs.rmSync(repo.root, { recursive: true, force: true });
}

console.log("REPO_DETECTION_ENUMERATION_V1_PASS");
