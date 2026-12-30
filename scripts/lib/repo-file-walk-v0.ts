import fs from "node:fs";
import path from "node:path";

// One skip list and one uncapped walk for every repo-scan reader (detection, DATA inventory discovery and
// DATA dispatch), so they all see the same repo. Each reader used to keep its own list and its own
// file-count/depth cap in readdir order, which silently dropped whatever enumerated last (cal.com's
// packages/prisma/schema.prisma) and let readers disagree about which files exist. Names are cheap;
// readers cap content reads themselves where they must.
export const REPO_WALK_SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "topology",
  "agent-context-readiness",
  "fixtures",
  "test-fixtures",
  "__fixtures__",
  "testdata",
]);

/** Full paths of every regular file under repoRoot whose name passes `accept`, sorted. */
export function walkRepoFiles(repoRoot: string, accept: (fileName: string) => boolean = () => true): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skip, never throw while scanning
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!REPO_WALK_SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (entry.isFile() && accept(entry.name)) {
        out.push(path.join(dir, entry.name));
      }
    }
  }
  if (fs.existsSync(repoRoot)) walk(repoRoot);
  return out.sort();
}
