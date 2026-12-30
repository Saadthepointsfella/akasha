// Native scip-python: the Python semantic provider runs on the host's Node, on every OS, without Docker.
//
// scip-python (0.6.6 through 0.6.8) builds `new RegExp(path.sep, "g")` in virtualenv/PythonEnvironment.ts
// to turn a package's file list ("fastapi/routing.py") into module names ("fastapi.routing"). Those lists
// are always "/"-separated, whatever the OS. On Windows path.sep is a lone backslash: first an invalid
// pattern that kills the indexer at load, and once escaped, a pattern that never matches, so no module
// maps to its package and every name imported from a dependency is emitted as a `local` symbol. The
// preload below rewrites that one expression to match either separator as the bundle is compiled, in
// memory; the installed package is never modified. When an upstream release stops containing the
// expression the preload changes nothing.
//
// The indexer runs with --environment pointing at a package list read from the host interpreter
// (importlib.metadata, read-only). Without it scip-python shells out to pip for every installed package,
// which is slow and can fail; nothing is installed and no repository build hook runs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SCIP_PYTHON_SEPARATOR_SITE = 'new RegExp(o.sep,"g")';
const SEPARATOR_FIX = "/[\\\\/]/g";
// Upstream rethrows a per-file walk error, so one file Pyright cannot evaluate (unbounded recursion in its
// protocol checks on stanford-crfm/helm) loses the whole index. Skip that file's document and record it.
export const SCIP_PYTHON_FILE_ERROR_SITE = "try{p.walk(h)}catch(e){throw{currentFilepath:i.getFilePath(),error:e}}";
const FILE_ERROR_FIX = "try{p.walk(h)}catch(e){globalThis.__akashaScipSkip(i.getFilePath(),e);return}";

const PRELOAD = `// Written by Akasha: two in-memory rewrites of scip-python's bundle (the installed package is untouched).
const fs = require("fs");
const Module = require("module");
const REWRITES = ${JSON.stringify([[SCIP_PYTHON_SEPARATOR_SITE, SEPARATOR_FIX], [SCIP_PYTHON_FILE_ERROR_SITE, FILE_ERROR_FIX]])};
globalThis.__akashaScipSkip = (file, error) => {
  const message = String((error && (error.message || error)) || "unknown").split("\\n")[0].slice(0, 300);
  fs.appendFileSync(process.env.AKASHA_SCIP_PYTHON_SKIPPED_FILE, JSON.stringify({ file, error: message }) + "\\n");
};
const compile = Module.prototype._compile;
Module.prototype._compile = function (content, filename) {
  if (/scip-python[\\\\/]dist[\\\\/]scip-python\\.js$/.test(filename)) {
    for (const [site, fix] of REWRITES) if (content.includes(site)) content = content.split(site).join(fix);
  }
  return compile.call(this, content, filename);
};
`;

const ENVIRONMENT_SCRIPT = `import json, sys
from importlib import metadata
pkgs = []
for d in metadata.distributions():
    try:
        n = d.metadata["Name"] or d.name
        v = d.version or "0.0.0"
        f = [str(x) for x in (d.files or [])][:5000] or [f"{n}-{v}.dist-info/METADATA"]
        pkgs.append({"name": str(n), "version": str(v), "files": f})
    except Exception:
        pass
json.dump(pkgs, open(sys.argv[1], "w"))
print(len(pkgs))
`;

export type NativeScipPythonOutcome =
  | "INDEXED"
  | "PYTHON_SEMANTIC_OUT_OF_MEMORY"
  | "PYTHON_SEMANTIC_TIMEOUT"
  | "PYTHON_SEMANTIC_INDEX_FAILED";

export interface NativeScipPythonRun {
  outcome: NativeScipPythonOutcome;
  status: number | null;
  signal: string | null;
  elapsedMs: number;
  heapMb: number;
  environmentPackages: number | null;
  /** Files Pyright could not evaluate; their rows stay on the syntax tier. */
  skippedFiles: Array<{ file: string; error: string }>;
  command: string[];
  stdoutTail: string[];
  stderrTail: string[];
}

/** `@sourcegraph/scip-python`'s entry script (index.js), found the way the bundled scip-typescript is. */
export function resolveScipPythonEntry(seeds: string[]): string | null {
  const rel = path.join("@sourcegraph", "scip-python", "index.js");
  for (const seed of seeds) {
    let dir = path.resolve(seed);
    for (let i = 0; i < 8; i++) {
      const candidate = path.join(dir, "node_modules", rel);
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

export function scipPythonVersion(entry: string): string | null {
  try { return String(JSON.parse(fs.readFileSync(path.join(path.dirname(entry), "package.json"), "utf8")).version || "") || null; } catch { return null; }
}

/** Out of memory is a typed outcome: V8 prints this before aborting, on every OS. */
export function isNodeOutOfMemory(stderr: string): boolean {
  return /JavaScript heap out of memory|Reached heap limit|Allocation failed - process out of memory/i.test(stderr);
}

export function runScipPythonNative(input: {
  entry: string;
  repo: string;
  out: string;
  heapMb: number;
  timeoutMs: number;
  python: string | null;
  environmentFile?: string | null;
}): NativeScipPythonRun {
  fs.mkdirSync(input.out, { recursive: true });
  const preload = path.join(input.out, "scip-python-separator-preload.cjs");
  fs.writeFileSync(preload, PRELOAD, "utf8");
  let environment = input.environmentFile && fs.existsSync(input.environmentFile) ? input.environmentFile : path.join(input.out, "env.json");
  let environmentPackages: number | null = null;
  if (environment === path.join(input.out, "env.json")) {
    const script = path.join(input.out, "scip-python-environment.py");
    fs.writeFileSync(script, ENVIRONMENT_SCRIPT, "utf8");
    const listed = input.python ? spawnSync(input.python, [script, environment], { encoding: "utf8", timeout: 120_000, windowsHide: true }) : null;
    if (listed?.status === 0 && fs.existsSync(environment)) environmentPackages = Number(String(listed.stdout).trim()) || 0;
    else { fs.writeFileSync(environment, "[]\n", "utf8"); environmentPackages = 0; }
  }
  const indexPath = path.join(input.out, "index.scip");
  fs.rmSync(indexPath, { force: true });
  const command = [
    process.execPath, `--max-old-space-size=${input.heapMb}`, "--require", preload, input.entry,
    "index", ".", "--project-name=akasha-repo-python", "--project-version=0.0.0",
    `--environment=${environment}`, `--output=${indexPath}`,
  ];
  const skippedLog = path.join(input.out, "scip-python-skipped-files.ndjson");
  fs.rmSync(skippedLog, { force: true });
  const started = Date.now();
  const run = spawnSync(command[0]!, command.slice(1), {
    cwd: input.repo, encoding: "utf8", timeout: input.timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: "", AKASHA_SCIP_PYTHON_SKIPPED_FILE: skippedLog },
  });
  const skippedFiles = fs.existsSync(skippedLog)
    ? fs.readFileSync(skippedLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { file: string; error: string })
      .map((row) => ({ file: path.relative(input.repo, row.file).split(path.sep).join("/"), error: row.error }))
    : [];
  const stderr = String(run.stderr || "");
  const stdout = String(run.stdout || "");
  const timedOut = (run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const indexed = run.status === 0 && fs.existsSync(indexPath) && fs.statSync(indexPath).size > 0;
  if (indexed && path.sep === "\\") {
    const bytes = fs.readFileSync(indexPath);
    if (normalizeScipDocumentPaths(bytes) > 0) fs.writeFileSync(indexPath, bytes);
  }
  const outcome: NativeScipPythonOutcome = indexed ? "INDEXED"
    : isNodeOutOfMemory(stderr + stdout) ? "PYTHON_SEMANTIC_OUT_OF_MEMORY"
    : timedOut ? "PYTHON_SEMANTIC_TIMEOUT"
    : "PYTHON_SEMANTIC_INDEX_FAILED";
  return {
    outcome, status: run.status, signal: run.signal ? String(run.signal) : null, elapsedMs: Date.now() - started,
    heapMb: input.heapMb, environmentPackages, skippedFiles, command: command.map((part) => part.replace(/\\/g, "/")),
    stdoutTail: stdout.split(/\r?\n/).slice(-20), stderrTail: stderr.split(/\r?\n/).slice(-30),
  };
}

/**
 * SCIP document paths are "/"-separated. scip-python on Windows writes path.relative() output, so every
 * Document.relative_path (Index field 2, Document field 1) carries backslashes and no substrate row joins.
 * Rewrites those fields in place; "\\" and "/" are one byte each, so no length prefix changes.
 */
export function normalizeScipDocumentPaths(buffer: Buffer): number {
  let rewritten = 0;
  const varint = (pos: number): [number, number] => {
    let value = 0, shift = 0, byte = 0;
    do { byte = buffer[pos++]!; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80);
    return [value, pos];
  };
  const skip = (wire: number, pos: number): number => {
    if (wire === 0) return varint(pos)[1];
    if (wire === 1) return pos + 8;
    if (wire === 5) return pos + 4;
    if (wire === 2) { const [length, at] = varint(pos); return at + length; }
    throw new Error(`SCIP_INDEX_UNSUPPORTED_WIRE_TYPE: ${wire}`);
  };
  let pos = 0;
  while (pos < buffer.length) {
    const [key, afterKey] = varint(pos);
    const field = Math.floor(key / 8), wire = key & 7;
    if (field === 2 && wire === 2) {
      const [length, start] = varint(afterKey);
      const end = start + length;
      let inner = start;
      while (inner < end) {
        const [innerKey, afterInnerKey] = varint(inner);
        if (Math.floor(innerKey / 8) === 1 && (innerKey & 7) === 2) {
          const [pathLength, pathStart] = varint(afterInnerKey);
          for (let i = pathStart; i < pathStart + pathLength; i++) if (buffer[i] === 0x5c) { buffer[i] = 0x2f; rewritten += 1; }
          inner = pathStart + pathLength;
        } else inner = skip(innerKey & 7, afterInnerKey);
      }
      pos = end;
    } else pos = skip(wire, afterKey);
  }
  return rewritten;
}

/** Memory the semantic index needs (Node heap plus process overhead) against what this machine has. */
export const SEMANTIC_OVERHEAD_MB = 1024;
export function semanticMemoryShortfall(heapMb: number, totalMemoryMb = Math.floor(os.totalmem() / (1024 * 1024))): { neededMb: number; totalMb: number } | null {
  const neededMb = heapMb + SEMANTIC_OVERHEAD_MB;
  // Leave a quarter of the machine to the OS and the scan's other processes.
  return neededMb > Math.floor(totalMemoryMb * 0.75) ? { neededMb, totalMb: totalMemoryMb } : null;
}
