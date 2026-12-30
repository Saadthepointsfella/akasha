// Django/SQLAlchemy DATA in the default (ast) scan mode, and honest dispatch failure.
// - With only the Python AST substrate (no scip_python), the Django adapter still yields DATA objects
//   from static model source; every code reference is a typed unknown, never an accepted ray.
// - A child adapter that exits non-zero is a failure, not "ran_with_unknowns".
// - Django's convention table name uses the app directory (saleor/account/models.py -> account_*),
//   not the repo's top-level folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runRepoPythonOrmDispatch } from "./repo-python-orm-dispatch-v0";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "akasha-orm-ast-"));
const repo = path.join(root, "repo");
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
write("manage.py", "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')\n");
write("shop/__init__.py", "");
write("shop/account/__init__.py", "");
write("shop/account/models.py", [
  "from django.db import models",
  "",
  "class Address(models.Model):",
  "    city = models.CharField(max_length=64)",
  "",
  "class Customer(models.Model):",
  "    email = models.EmailField()",
  "    class Meta:",
  "        db_table = 'customers'",
  "",
].join("\n"));
write("shop/order/__init__.py", "");
write("shop/order/models.py", "from django.db import models\n\nclass Address(models.Model):\n    line1 = models.CharField(max_length=64)\n");
write("shop/account/views.py", "from .models import Address\n\ndef first():\n    return Address.objects.filter(city='x').first()\n");

// Python AST substrate only (what `--python-scan-mode ast` produces): a merged/v1 summary, no SCIP rows.
const astTarget = path.join(root, "ast-target");
const merged = path.join(astTarget, "language-substrate/python/merged/v1");
fs.mkdirSync(merged, { recursive: true });
fs.writeFileSync(path.join(merged, "language_substrate_summary.json"), JSON.stringify({ schemaVersion: "akasha.language_substrate_summary.v0", substrateEvidenceTier: "python_ast", counts: { files: 5 } }));
fs.writeFileSync(path.join(merged, "language_references.ndjson"), "");

const ast = runRepoPythonOrmDispatch({
  adapterId: "django-orm",
  repoRoot: repo,
  targetRoot: astTarget,
  outputRoot: path.join(root, "out-ast/django-orm"),
  planEntryId: "plan:django",
  evidenceRefs: ["fixture:django"],
  substrateTier: "python_ast",
});
const names = ast.dataObjects.map((row) => row.qualified_name).sort();
assert.deepEqual(names, ["django.account_address", "django.customers", "django.order_address"], `Django DATA objects from the AST substrate (got ${names.join(", ")})`);
assert.equal(ast.rays.length, 0, "no accepted ray without semantic (scip_python) backing");
assert.equal(ast.result.status, "ran_with_unknowns");
assert.ok(ast.unknowns.some((row) => row.kind === "DJANGO_DATA_RAYS_REQUIRE_SEMANTIC_PYTHON"), "references are recorded as a typed unknown");
assert.equal(ast.summary.substrateTier, "python_ast");

// A child that fails (here: no language substrate at all -> adapter exits 1) is a failure.
const emptyTarget = path.join(root, "empty-target");
fs.mkdirSync(emptyTarget, { recursive: true });
const failed = runRepoPythonOrmDispatch({
  adapterId: "django-orm",
  repoRoot: repo,
  targetRoot: emptyTarget,
  outputRoot: path.join(root, "out-failed/django-orm"),
  planEntryId: "plan:django",
  evidenceRefs: ["fixture:django"],
  substrateTier: "python_ast",
});
assert.equal(failed.result.status, "failed_with_diagnostics", "a non-zero adapter exit is reported as a failure");
assert.equal(failed.dataObjects.length, 0, "a failed adapter contributes no DATA objects");
assert.ok(failed.unknowns.some((row) => row.kind === "PYTHON_ORM_ADAPTER_FAILED"), "the failure is a typed unknown");

fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log("REPO_PYTHON_ORM_DISPATCH_AST_TIER_V1_PASS");
