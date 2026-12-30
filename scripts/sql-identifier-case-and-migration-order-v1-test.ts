// SQL identifiers follow Postgres rules: unquoted identifiers fold to lower case, quoted ones keep their
// case. Migrations apply in order, including DROP TABLE and RENAME. documenso showed 58 Prisma MixedCase
// stars, 58 lowercase SQL twins of the same tables and 10 stars for tables a later migration dropped.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeSqlIdentifier, parseStaticSqlTarget } from "./raw-sql-parser-v0";
import { discoverDataInventoryFromSql } from "./repo-data-inventory-discovery-v0";
import { discoverDataInventoryFromPrisma } from "./repo-prisma-inventory-discovery-v0";
import { runRepoRawSqlDispatch } from "./repo-raw-sql-dispatch-v0";
import { buildRepoRenderPack } from "./build-repo-render-pack-v0";

// 1) Identifier folding.
assert.equal(normalizeSqlIdentifier("\"User\""), "User", "a quoted identifier keeps its case");
assert.equal(normalizeSqlIdentifier("User"), "user", "an unquoted identifier folds to lower case");
assert.equal(normalizeSqlIdentifier("  users "), "users");
assert.equal(parseStaticSqlTarget("SELECT * FROM \"public\".\"Recipient\" WHERE id = 1")?.qualifiedName, "public.Recipient");
assert.equal(parseStaticSqlTarget("select * from Recipient")?.qualifiedName, "public.recipient");

// 2) Prisma + its migrations: one object per table, dropped tables gone, renames applied in order.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-sql-case-"));
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
write("packages/prisma/schema.prisma", [
  "model User {",
  "  id         Int       @id",
  "  verifiedAt DateTime?",
  "}",
  "model Avatar {",
  "  id Int @id",
  "  @@map(name: \"avatars\")",
  "}",
  "model NewName {",
  "  id Int @id",
  "}",
  "",
].join("\n"));
write("packages/prisma/migrations/20230101000000_init/migration.sql", [
  "CREATE TABLE \"User\" (\"id\" SERIAL NOT NULL, \"emailVerified\" TIMESTAMP(3), \"legacy\" TEXT, CONSTRAINT \"User_pkey\" PRIMARY KEY (\"id\"));",
  "CREATE TABLE \"Legacy\" (\"id\" SERIAL NOT NULL);",
  "CREATE TABLE \"OldName\" (\"id\" SERIAL NOT NULL);",
  "CREATE TABLE plain_lower (id int);",
  "CREATE TABLE \"avatars\" (\"id\" SERIAL NOT NULL);",
  "CREATE EVENT TRIGGER t ON ddl_command_end WHEN TAG IN ('CREATE TABLE', 'CREATE TABLE AS') EXECUTE PROCEDURE f();",
  "",
].join("\n"));
write("packages/prisma/migrations/20230201000000_cleanup/migration.sql", [
  "-- DropTable",
  "DROP TABLE \"Legacy\";",
  "ALTER TABLE \"OldName\" RENAME TO \"NewName\";",
  "ALTER TABLE \"User\" RENAME COLUMN \"emailVerified\" TO \"verifiedAt\";",
  "ALTER TABLE \"User\" DROP COLUMN \"legacy\";",
  "",
].join("\n"));
// SQLite-style table rebuild documented in a comment that itself contains DDL text.
write("packages/prisma/migrations/20230401000000_rebuild/migration.sql", [
  "CREATE TABLE new_plain_lower (id int, label text);",
  "DROP TABLE plain_lower;",
  "-- 7. Change the name of new_X to X using: ALTER TABLE new_X RENAME TO X.",
  "ALTER TABLE new_plain_lower RENAME TO plain_lower;",
  "",
].join("\n"));
write("packages/prisma/migrations/20230301000000_recreate/migration.sql", "CREATE TABLE \"Legacy\" (\"id\" SERIAL NOT NULL, \"note\" TEXT);\nDROP TABLE IF EXISTS \"Legacy\" CASCADE;\n");
write("apps/web/report.ts", [
  "export const a = (db: any) => db.query(\"SELECT * FROM \\\"User\\\"\");",
  "export const b = (db: any) => db.query(\"select * from plain_lower\");",
  "export const c = (db: any) => db.query(\"select * from user\");",
  "",
].join("\n"));

const sql = discoverDataInventoryFromSql(root);
const sqlNames = sql.objects.map((row) => row.qualified_name).sort();
assert.deepEqual(sqlNames, ["public.NewName", "public.User", "public.avatars", "public.plain_lower"], `SQL inventory after migrations in order (got ${sqlNames.join(", ")})`);
const userColumns = sql.attributes.filter((row) => row.parent_qualified_name === "public.User").map((row) => row.attribute_name).sort();
assert.deepEqual(userColumns, ["id", "verifiedAt"], `column rename and drop applied in order (got ${userColumns.join(", ")})`);
assert.ok(sql.attributes.every((row) => row.parent_qualified_name !== "public.Legacy"), "attributes of a dropped table are gone");
assert.ok(sql.unknowns.some((row) => row.reason === "sql_table_dropped_by_later_migration"), "a dropped table is recorded, not silently forgotten");

const prisma = discoverDataInventoryFromPrisma(root);
const prismaNames = new Set(prisma.objects.map((row) => row.qualified_name));
for (const name of ["public.User", "public.NewName", "public.avatars"]) assert.ok(prismaNames.has(name), `Prisma model ${name} has the same qualified name as its SQL table`);

// 3) Raw SQL resolves by the same normalization, with no last-wins collision between User and user.
const lowerUser = { data_object_id: "repo-data:table:lower-user", schema_name: "public", object_name: "user", qualified_name: "public.user", object_kind: "table", ray_eligible: true, evidence_refs: [] };
const objects = [...sql.objects, lowerUser] as any[];
const dispatch = runRepoRawSqlDispatch({ repoRoot: path.join(root, "apps"), dataObjects: objects, outputRoot: path.join(root, "out/raw-sql"), planEntryId: "plan:raw-sql", evidenceRefs: [] });
const targets = dispatch.rays.map((ray) => ray.target_qualified_name).sort();
assert.deepEqual(targets, ["public.User", "public.plain_lower", "public.user"], `each SQL reference resolves to its own table (got ${targets.join(", ")})`);
const quotedRay = dispatch.rays.find((ray) => ray.target_qualified_name === "public.User")!;
assert.equal(quotedRay.target_data_object_id, sql.objects.find((row) => row.qualified_name === "public.User")!.data_object_id);

// 4) Render stars carry the number of attributes joined to them.
const target = path.join(root, "target");
fs.mkdirSync(path.join(target, "data-inventory"), { recursive: true });
fs.writeFileSync(path.join(target, "data-inventory/akasha-data-objects.json"), JSON.stringify(sql.objects));
fs.writeFileSync(path.join(target, "data-inventory/akasha-data-attributes.ndjson"), sql.attributes.map((row) => JSON.stringify(row)).join("\n") + "\n");
fs.mkdirSync(path.join(target, "adapter-outputs/raw-sql"), { recursive: true });
fs.writeFileSync(path.join(target, "adapter-outputs/raw-sql/repo_raw_sql_data_rays.ndjson"), dispatch.rays.filter((ray) => ray.target_qualified_name !== "public.user").map((ray) => JSON.stringify(ray)).join("\n") + "\n");
const build = buildRepoRenderPack({ targetRoot: target, repoScanManifest: {} });
assert.equal(build.produced, true);
const stars = fs.readFileSync(path.join(target, "render-pack/v1/render_data_stars.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const userStar = stars.find((star) => star.qualified_name === "public.User");
assert.equal(userStar?.attribute_count, 2, "a star's attribute_count is its joined attributes");
const renderAttributes = fs.readFileSync(path.join(target, "render-pack/v1/render_data_attributes.ndjson"), "utf8").trim().split("\n").filter(Boolean).length;
assert.equal(stars.reduce((sum, star) => sum + star.attribute_count, 0), renderAttributes, "star attribute counts sum to the rendered attributes");

fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log("SQL_IDENTIFIER_CASE_AND_MIGRATION_ORDER_V1_PASS");
