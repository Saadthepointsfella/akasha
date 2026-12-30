// Label an UNKNOWN site by what kind of code caused it. Used only for the refusal histogram, never by Akasha.
import fs from "node:fs";
import path from "node:path";

const TEST_PATH = /(^|\/)(tests?|__tests__|testing|spec|benches|fuzz)\/|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)conftest\.py$/;
const GENERATED = /(^|\/)(dist|build|generated|gen|out|target)\/|\.generated\.|\.min\.js$/;
const STUB = /\.pyi$|\.d\.[cm]?ts$/;

export function classifySite(repoDir, site, name = "") {
  const p = site.path ?? "";
  const reason = String(site.reason ?? "");
  let text = "";
  try { text = fs.readFileSync(path.join(repoDir, p), "utf8").split(/\r?\n/)[(site.line ?? 1) - 1] ?? ""; } catch {}
  if (/doctest|doc-comment/i.test(reason) || /^\s*(\/\/\/|\/\/!|>>>|\.\.\.\s)/.test(text)) return "doctest";
  if (STUB.test(p)) return "stub";
  if (GENERATED.test(p) || /OUTSIDE_PROVIDER_PROGRAM/.test(reason) && !/\.(py|[cm]?tsx?|rs)$/.test(p)) return "generated-or-non-source";
  if (/^\s*(#|\/\/|\/?\*)/.test(text)) return "comment";
  if (/same-terminal|same.?name/i.test(reason)) return "same-named-sibling";
  if (/^\s*(export\s+(\*|\{|type\s+\{)[^;]*from|pub\s+(\(crate\)\s+)?use\s|from\s+\S+\s+import\s|__all__)/.test(text)) return "re-export";
  if (name && [...text.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)].some((m) => m[2].includes(name))) return "string-literal";
  if (TEST_PATH.test(p)) return "test-file";
  return "other";
}
