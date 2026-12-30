import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const documents = [
  "README.md", "SETUP.md", "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md", "THIRD_PARTY_NOTICES.md",
  "docs/QUICKSTART.md", "docs/INSTALLATION.md", "docs/CLAUDE-CODE.md", "docs/CODEX.md", "docs/MCP.md",
  "docs/OPERATIONS.md", "docs/CUSTOM-OPERATIONS.md", "docs/MOSAIC.md", "docs/SAFETY-MODEL.md",
  "docs/LIMITATIONS.md", "docs/TROUBLESHOOTING.md",
];
const missing = [];
for (const document of documents) {
  const absolute = path.join(root, document);
  if (!fs.existsSync(absolute)) { missing.push({ document, target: document, reason: "DOCUMENT_MISSING" }); continue; }
  const text = fs.readFileSync(absolute, "utf8");
  for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const raw = match[1].trim();
    if (/^(?:https?:|mailto:|#)/i.test(raw)) continue;
    const target = raw.replace(/^<|>$/g, "").split("#", 1)[0];
    if (target && !fs.existsSync(path.resolve(path.dirname(absolute), target))) missing.push({ document, target, reason: "LINK_TARGET_MISSING" });
  }
}
if (missing.length) {
  console.error(JSON.stringify({ verdict: "PUBLIC_DOCS_LINK_CHECK_FAIL", missing }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ verdict: "PUBLIC_DOCS_LINK_CHECK_PASS", documents: documents.length }, null, 2));
