// Import specifiers the substrate left unresolved, resolved to repository files by the language's own rules:
// TypeScript relative paths, workspace package names (package.json) and tsconfig `paths` aliases; Rust `crate::`,
// `super::`, `self::` and workspace crate names (Cargo.toml). Every link made here is a syntax-tier import.
import fs from "node:fs";
import path from "node:path";

const TS_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const readText = (file: string): string | null => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const readJsonc = (file: string): any => { const text = readText(file); if (!text) return null; try { return JSON.parse(text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1").replace(/,(\s*[}\]])/g, "$1")); } catch { return null; } };

export interface ImportResolver { resolve(fromFile: string, spec: string, language: string): string | null }

/** Build once per scan from the repository tree and the set of files the scan saw. */
export function importResolver(repo: string | null, files: Set<string>): ImportResolver {
  const dirs = [...new Set([...files].flatMap((f) => { const parts = f.split("/"); return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/")); }))].concat([""]).sort();
  const at = (dir: string, name: string) => (repo ? path.join(repo, dir, name) : "");
  // Workspace packages and crates by name; tsconfig path aliases per directory.
  const packages = new Map<string, string>(), crates = new Map<string, string>(), aliases: Array<{ dir: string; prefix: string; targets: string[] }> = [];
  if (repo) for (const dir of dirs) {
    const pkg = readJsonc(at(dir, "package.json"));
    if (pkg?.name) packages.set(String(pkg.name), dir);
    const cargo = readText(at(dir, "Cargo.toml"));
    const name = cargo?.match(/\[package\][^[]*?\bname\s*=\s*"([^"]+)"/)?.[1];
    if (name) crates.set(name.replace(/-/g, "_"), dir);
    const ts = readJsonc(at(dir, "tsconfig.json"));
    const base = path.posix.join(dir, String(ts?.compilerOptions?.baseUrl ?? "."));
    for (const [key, targets] of Object.entries((ts?.compilerOptions?.paths ?? {}) as Record<string, string[]>)) {
      aliases.push({ dir, prefix: key.replace(/\*$/, ""), targets: targets.map((t) => path.posix.join(base, t.replace(/\*$/, ""))) });
    }
  }
  aliases.sort((a, b) => b.dir.length - a.dir.length || b.prefix.length - a.prefix.length);
  const norm = (p: string) => path.posix.normalize(p).replace(/^\.\//, "").replace(/\/$/, "");
  const tsFile = (base: string): string | null => {
    const b = norm(base);
    if (files.has(b)) return b;
    const stem = b.replace(/\.(m|c)?jsx?$/, "");
    for (const ext of TS_EXT) if (files.has(stem + ext)) return stem + ext;
    for (const ext of TS_EXT) if (files.has(`${b}/index${ext}`)) return `${b}/index${ext}`;
    return null;
  };
  const crateOf = (file: string) => { let best = ""; for (const dir of crates.values()) if ((dir === "" || file.startsWith(`${dir}/`)) && dir.length >= best.length) best = dir; return [...crates.values()].includes(best) ? best : null; };
  const rustModule = (srcDir: string, segments: string[]): string | null => {
    for (let n = segments.length; n >= 1; n--) {
      const p = path.posix.join(srcDir, ...segments.slice(0, n));
      for (const candidate of [`${p}.rs`, `${p}/mod.rs`]) if (files.has(norm(candidate))) return norm(candidate);
    }
    return null;
  };
  return {
    resolve(fromFile, spec, language) {
      if (language === "typescript") {
        if (spec.startsWith(".")) return tsFile(path.posix.join(path.posix.dirname(fromFile), spec));
        for (const alias of aliases) if ((alias.dir === "" || fromFile.startsWith(`${alias.dir}/`)) && spec.startsWith(alias.prefix) && alias.prefix) {
          for (const target of alias.targets) { const hit = tsFile(target + spec.slice(alias.prefix.length)); if (hit) return hit; }
        }
        const scoped = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
        const dir = packages.get(scoped);
        if (dir === undefined) return null;
        const sub = spec.slice(scoped.length).replace(/^\//, "");
        for (const base of sub ? [`${dir}/src/${sub}`, `${dir}/${sub}`] : [`${dir}/src/index`, `${dir}/index`, `${dir}/src`]) { const hit = tsFile(base); if (hit) return hit; }
        return null;
      }
      if (language === "rust") {
        const parts = spec.replace(/::\{.*$/, "").split("::").filter(Boolean);
        if (!parts.length) return null;
        const crate = crateOf(fromFile);
        if (parts[0] === "crate" && crate !== null) return rustModule(path.posix.join(crate, "src"), parts.slice(1));
        if (parts[0] === "super" || parts[0] === "self") {
          let dir = path.posix.dirname(fromFile);
          const stem = path.posix.basename(fromFile, ".rs");
          if (parts[0] === "self" && !["mod", "lib", "main"].includes(stem)) dir = path.posix.join(dir, stem);
          let i = 0; while (parts[i] === "super") { if (["mod", "lib", "main"].includes(path.posix.basename(fromFile, ".rs")) || i > 0) dir = path.posix.dirname(dir); i++; }
          return rustModule(dir, parts.slice(parts[0] === "self" ? 1 : i));
        }
        const target = crates.get(parts[0]!);
        if (target !== undefined) return rustModule(path.posix.join(target, "src"), parts.slice(1)) ?? (files.has(norm(`${target}/src/lib.rs`)) ? norm(`${target}/src/lib.rs`) : null);
        return null;
      }
      return null;
    },
  };
}
