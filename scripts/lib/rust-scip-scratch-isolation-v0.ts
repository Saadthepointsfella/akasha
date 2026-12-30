// Rust SCIP build isolation (rust-scip-build-isolation-v0).
//
// The host rust-analyzer scip backend previously ran IN-PLACE on the target clone. CARGO_TARGET_DIR redirects
// `target/`, but build scripts (e.g. tauri's build.rs) write generated files into the SOURCE tree regardless —
// mutating the target (21 files on tauri). Fix: copy the target to a disposable scratch dir, build+index THERE,
// then normalize the SCIP index's project_root back to the original repo path so no scratch path leaks into served
// artifacts. A mutation tripwire asserts the original clone is unchanged.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const RUST_SCIP_MUTATED_TARGET_REASON = "RUST_SCIP_RUN_MUTATED_TARGET";
export const RUST_SCIP_PATH_LEAK_REASON = "RUST_SCIP_HOST_PATH_LEAK";

// Directories/files never copied into scratch (vcs, build outputs, deps). rust-analyzer needs Cargo.toml/Cargo.lock
// + src + build.rs, none of which are excluded here. .git is excluded (scip does not need it) for speed/space.
const COPY_EXCLUDE = new Set([".git", "target", "node_modules", ".venv", "venv", "dist", "build", "out", ".next", ".turbo", "__pycache__", "coverage"]);

export function copyRepoToScratch(repoAbs: string, scratchRepo: string): { copiedDirs: number; copiedFiles: number } {
  let copiedDirs = 0, copiedFiles = 0;
  fs.mkdirSync(scratchRepo, { recursive: true });
  const walk = (relDir: string) => {
    const srcDir = path.join(repoAbs, relDir);
    for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const rel = relDir ? path.join(relDir, ent.name) : ent.name;
      if (ent.isDirectory()) {
        if (relDir === "" && COPY_EXCLUDE.has(ent.name)) continue;      // exclude top-level heavy/vcs dirs
        if (COPY_EXCLUDE.has(ent.name)) continue;                       // and nested target/node_modules
        fs.mkdirSync(path.join(scratchRepo, rel), { recursive: true }); copiedDirs++;
        walk(rel);
      } else if (ent.isFile()) {
        try { fs.copyFileSync(path.join(repoAbs, rel), path.join(scratchRepo, rel)); copiedFiles++; } catch { /* skip unreadable */ }
      }
      // symlinks: skip (avoid escaping scratch)
    }
  };
  walk("");
  return { copiedDirs, copiedFiles };
}

// ---- SCIP protobuf: rewrite Index.metadata(1).project_root(3) from scratch URI to original URI ----
// Only two length prefixes are affected (project_root string len + Metadata message len); documents (field 2) follow
// and are unaffected (their relative_path values never contain the scratch abs path).
function readVarint(buf: Buffer, at: number): { value: number; next: number } {
  let value = 0, shift = 0, i = at;
  for (;;) { const b = buf[i++]!; value |= (b & 0x7f) << shift; if ((b & 0x80) === 0) break; shift += 7; }
  return { value, next: i };
}
function encodeVarint(value: number): Buffer {
  const out: number[] = [];
  let v = value >>> 0;
  do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v);
  return Buffer.from(out);
}

// Rewrites index.scip in place if Metadata.project_root references scratchAbs. Robust to field order and to both
// path separator forms (the URI is `file://C:\..` with backslashes on Windows). Adjusts the project_root string
// length prefix and the enclosing Metadata length prefix. project_root is the only place the scratch abs path
// appears (document relative_path values are repo-relative — verified empirically).
export function normalizeScipProjectRoot(indexPath: string, scratchAbs: string, originalAbs: string): { changed: boolean } {
  const buf = fs.readFileSync(indexPath);
  // Locate the top-level Index field 1 (Metadata), wire type 2, wherever it appears.
  let p = 0; let metaTagAt = -1, metaStart = -1, metaLen = -1;
  while (p < buf.length) {
    const tag = buf[p]!; const fieldNo = tag >> 3; const wire = tag & 0x7; const tagAt = p; p += 1;
    if (wire === 2) { const l = readVarint(buf, p); if (fieldNo === 1) { metaTagAt = tagAt; metaStart = l.next; metaLen = l.value; break; } p = l.next + l.value; }
    else if (wire === 0) { p = readVarint(buf, p).next; }
    else if (wire === 5) { p += 4; } else if (wire === 1) { p += 8; } else return { changed: false };
  }
  if (metaStart < 0) return { changed: false };
  const metaEnd = metaStart + metaLen;
  const meta = buf.subarray(metaStart, metaEnd);
  // find project_root: Metadata field 3, wire type 2
  let i = 0; let prStrStart = -1, prStrLen = -1, prTagAt = -1;
  while (i < meta.length) {
    const tag = meta[i]!; const fieldNo = tag >> 3; const wire = tag & 0x7; const tagAt = i; i += 1;
    if (wire === 2) { const l = readVarint(meta, i); const strStart = l.next; const strLen = l.value; if (fieldNo === 3) { prTagAt = tagAt; prStrStart = strStart; prStrLen = strLen; break; } i = strStart + strLen; }
    else if (wire === 0) { i = readVarint(meta, i).next; }
    else if (wire === 5) { i += 4; } else if (wire === 1) { i += 8; } else break;
  }
  if (prStrStart < 0) return { changed: false };
  const projectRoot = meta.subarray(prStrStart, prStrStart + prStrLen).toString("utf8");
  // Replace BOTH separator forms of the scratch path with the matching form of the original path.
  const scratchBs = scratchAbs; const scratchFs = scratchAbs.replace(/\\/g, "/");
  const originalBs = originalAbs; const originalFs = originalAbs.replace(/\\/g, "/");
  let newProjectRoot = projectRoot;
  if (newProjectRoot.includes(scratchBs)) newProjectRoot = newProjectRoot.split(scratchBs).join(originalBs);
  if (newProjectRoot.includes(scratchFs)) newProjectRoot = newProjectRoot.split(scratchFs).join(originalFs);
  if (newProjectRoot === projectRoot) return { changed: false }; // scratch not referenced
  const newStr = Buffer.from(newProjectRoot, "utf8");
  // rebuild Metadata: [bytes before the project_root field] + [tag 0x1a] + [new len varint] + [new str] + [after]
  const newMeta = Buffer.concat([meta.subarray(0, prTagAt), Buffer.from([meta[prTagAt]!]), encodeVarint(newStr.length), newStr, meta.subarray(prStrStart + prStrLen)]);
  // rebuild Index: [before metaTag] + [metaTag byte] + [newMetaLenVarint] + [newMeta] + [after old meta]
  const newIndex = Buffer.concat([buf.subarray(0, metaTagAt + 1), encodeVarint(newMeta.length), newMeta, buf.subarray(metaEnd)]);
  fs.writeFileSync(indexPath, newIndex);
  return { changed: true };
}

// Scan a file (text or binary) for any occurrence of the scratch root path.
export function fileContainsPath(filePath: string, scratchAbs: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const buf = fs.readFileSync(filePath);
  const variants = [scratchAbs, scratchAbs.replace(/\\/g, "/")];
  return variants.some((v) => buf.includes(Buffer.from(v, "utf8")));
}

// git porcelain of a repo (empty array if not a git repo). Used by the mutation tripwire.
export function gitPorcelain(repoAbs: string): string[] {
  try {
    if (!fs.existsSync(path.join(repoAbs, ".git"))) return [];
    const r = spawnSync("git", ["-C", repoAbs, "status", "--porcelain"], { encoding: "utf8", timeout: 60000 });
    if (r.status !== 0) return [];
    return String(r.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean);
  } catch { return []; }
}

export function makeScratchDir(repoAbs: string): string {
  const base = path.basename(repoAbs.replace(/[\\/]+$/, "")) || "repo";
  return fs.mkdtempSync(path.join(os.tmpdir(), `akasha-rust-scip-${base}-`));
}
