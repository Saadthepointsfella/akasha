// Dispatch and inventory walkers must see the same whole repo that detection sees: no silent file-count
// or depth cap in readdir order. A call site past 6000 files or below depth 10 is still a call site.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverDataInventoryFromPrisma } from "./repo-prisma-inventory-discovery-v0";
import { discoverDataInventoryFromSql } from "./repo-data-inventory-discovery-v0";
import { runRepoPrismaDispatch } from "./repo-prisma-dispatch-v0";
import { runRepoRawSqlDispatch } from "./repo-raw-sql-dispatch-v0";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-dispatch-enum-"));
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
for (let i = 0; i < 6200; i += 1) write(`aaa-generated/file-${String(i).padStart(5, "0")}.ts`, "export {};\n");
const deep = "zzz/a/b/c/d/e/f/g/h/i/j/k";
write(`${deep}/prisma/schema.prisma`, "model Booking {\n  id Int @id\n}\n");
write(`${deep}/migrations/0001/migration.sql`, "CREATE TABLE ledger (id int);\n");
write(`${deep}/service.ts`, [
  "import { PrismaClient } from \"@prisma/client\";",
  "const prisma = new PrismaClient();",
  "export async function list(db: any) {",
  "  await prisma.booking.findMany();",
  "  return db.query(\"select * from ledger\");",
  "}",
  "",
].join("\n"));

const prismaInventory = discoverDataInventoryFromPrisma(root);
assert.deepEqual(prismaInventory.objects.map((row) => row.qualified_name), ["public.Booking"], "a schema.prisma below depth 10 is inventoried");
const sqlInventory = discoverDataInventoryFromSql(root);
assert.deepEqual(sqlInventory.objects.map((row) => row.qualified_name), ["public.ledger"], "a migration below depth 10 is inventoried");

const prisma = runRepoPrismaDispatch({ repoRoot: root, dataObjects: prismaInventory.objects as any, outputRoot: path.join(root, "out/prisma"), planEntryId: "plan:prisma", evidenceRefs: [] });
assert.equal(prisma.rays.length, 1, `a Prisma call site past 6000 files and below depth 10 becomes a ray (got ${prisma.rays.length})`);
const raw = runRepoRawSqlDispatch({ repoRoot: root, dataObjects: sqlInventory.objects as any, outputRoot: path.join(root, "out/raw-sql"), planEntryId: "plan:raw-sql", evidenceRefs: [] });
assert.ok(raw.rays.some((ray) => ray.source_file_ref.endsWith("service.ts")), "a raw SQL call site past 6000 files and below depth 10 becomes a ray");

fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log("REPO_DISPATCH_ENUMERATION_V1_PASS");
