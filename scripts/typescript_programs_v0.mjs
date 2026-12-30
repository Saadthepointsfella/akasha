import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const CONFIG = /^(?:ts|js)config.*\.json$/;

export function slash(value) { return value.replace(/\\/g, "/"); }

const hasCompilerApi = (ts) => typeof ts?.createLanguageService === "function" && typeof ts?.sys?.readFile === "function";

// The compiler whose JavaScript API reads this repository. The repository's own
// pin wins. TypeScript 7 (the native port) exports only its version from the
// package entry, so a 7.x pin uses Akasha's own JavaScript compiler and says so.
// Anything else without the API is a broken install and refuses.
export function loadTypeScript(repo) {
  const pinned = createRequire(path.join(repo, "package.json"))("typescript");
  if (hasCompilerApi(pinned)) return { ts: pinned, authority: "repo-pinned", version: pinned.version, pinnedVersion: pinned.version };
  if (Number.parseInt(String(pinned?.version), 10) >= 7) {
    const ts = createRequire(import.meta.url)("typescript");
    if (hasCompilerApi(ts)) return { ts, authority: "akasha-bundled-for-native-typescript", version: ts.version, pinnedVersion: pinned.version };
  }
  throw Object.assign(new Error(`typescript@${pinned?.version ?? "unknown"} exposes no JavaScript compiler API`), { code: "TYPESCRIPT_COMPILER_API_UNAVAILABLE" });
}

export function repoFile(repo, fileName) {
  const rel = slash(path.relative(repo, path.resolve(fileName)));
  return rel.startsWith("../") || path.isAbsolute(rel) || rel.startsWith("node_modules/") || rel.includes("/node_modules/") || rel.startsWith(".akasha/") ? null : rel;
}

function languageService(ts, repo, options, fileNames) {
  const roots = fileNames.map((file) => path.resolve(file));
  const host = {
    getCompilationSettings: () => options,
    getScriptFileNames: () => roots,
    getScriptVersion: () => "0",
    getScriptSnapshot: (file) => fs.existsSync(file) ? ts.ScriptSnapshot.fromString(fs.readFileSync(file, "utf8")) : undefined,
    getCurrentDirectory: () => repo,
    getDefaultLibFileName: (settings) => ts.getDefaultLibFilePath(settings),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
  };
  const service = ts.createLanguageService(host, ts.createDocumentRegistry());
  const program = service.getProgram();
  return { service, program, checker: program.getTypeChecker() };
}

export function loadPrograms(ts, repo) {
  const tracked = execFileSync("git", ["-c", `safe.directory=${slash(repo)}`, "ls-files", "-z"], { cwd: repo, encoding: "utf8", maxBuffer: 1 << 30 })
    .split("\0").filter((name) => name && !name.split("/").includes("node_modules"));
  const queue = tracked.filter((name) => CONFIG.test(path.posix.basename(name))).map((name) => path.resolve(repo, name));
  const seen = new Set();
  const options = new Map();
  const programs = [];
  while (queue.length) {
    const configFile = queue.shift();
    if (seen.has(configFile) || !fs.existsSync(configFile)) continue;
    seen.add(configFile);
    const config = ts.readConfigFile(configFile, ts.sys.readFile);
    if (config.error) continue;
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(configFile), undefined, configFile);
    for (const reference of parsed.projectReferences ?? []) queue.push(ts.resolveProjectReferencePath(reference));
    const key = slash(path.relative(repo, configFile));
    options.set(key, parsed.options);
    if (parsed.fileNames.length) programs.push({ config: key, dir: path.dirname(configFile), fileNames: parsed.fileNames, options: parsed.options });
  }
  const covered = new Set(programs.flatMap((row) => row.fileNames.map((file) => path.resolve(file))));
  const rest = tracked.filter((name) => SOURCE.test(name)).map((name) => path.resolve(repo, name)).filter((file) => !covered.has(file) && fs.existsSync(file));
  if (rest.length) {
    const base = options.get("tsconfig.json") ?? options.get("jsconfig.json") ?? ts.getDefaultCompilerOptions();
    programs.push({ config: null, dir: repo, fileNames: rest, options: { ...base, allowJs: true, noEmit: true, composite: false, incremental: false, rootDir: undefined } });
  }
  return programs.map((row) => ({ ...row, ...languageService(ts, repo, row.options, row.fileNames) }));
}

export function ownerProgram(programs, file) {
  const absolute = path.resolve(file);
  const rank = (row) => row.config === null ? -2 : absolute.startsWith(row.dir + path.sep) ? row.dir.length : -1;
  return programs.filter((row) => row.program.getSourceFile(absolute)).sort((a, b) => rank(b) - rank(a))[0];
}

export function loadedFiles(repo, programs) {
  return [...new Set(programs.flatMap((row) => row.program.getSourceFiles().map((sf) => repoFile(repo, sf.fileName)).filter(Boolean)))].sort();
}
