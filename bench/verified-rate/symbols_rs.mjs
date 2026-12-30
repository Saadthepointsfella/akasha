// Print the declarations of a Rust repository and how often each name is referenced, as JSON.
// A lexer drops comments, strings and char literals; references are the remaining identifier tokens in tracked .rs files.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const NON_SOURCE = /(^|\/)(tests|benches|examples|fuzz)\/|(^|\/)build\.rs$/;
const ITEM = new Set(["fn", "struct", "enum", "trait", "type", "const", "static", "union"]);

function lex(text) {
  const out = [];
  let i = 0, line = 1;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < n && text[i] !== "\n") i++; continue; }
    if (c === "/" && text[i + 1] === "*") {
      let depth = 1; i += 2;
      while (i < n && depth) {
        if (text[i] === "\n") line++;
        if (text[i] === "/" && text[i + 1] === "*") { depth++; i += 2; } else if (text[i] === "*" && text[i + 1] === "/") { depth--; i += 2; } else i++;
      }
      continue;
    }
    const raw = /^b?r(#*)"/.exec(text.slice(i, i + 12));
    if (raw) {
      const close = `"${raw[1]}`; let j = i + raw[0].length;
      while (j < n && text.slice(j, j + close.length) !== close) { if (text[j] === "\n") line++; j++; }
      i = j + close.length; continue;
    }
    if (c === '"' || (c === "b" && text[i + 1] === '"')) {
      let j = c === "b" ? i + 2 : i + 1;
      while (j < n && text[j] !== '"') { if (text[j] === "\\") j++; else if (text[j] === "\n") line++; j++; }
      i = j + 1; continue;
    }
    if (c === "'") {
      const ch = /^'(\\(x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^\\'])'/u.exec(text.slice(i, i + 14));
      if (ch) { i += ch[0].length; continue; }
      i++; while (i < n && /[A-Za-z0-9_]/.test(text[i])) i++; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1; while (j < n && /[A-Za-z0-9_]/.test(text[j])) j++;
      out.push({ t: "id", v: text.slice(i, j), line }); i = j; continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    out.push({ t: "p", v: c, line }); i++;
  }
  return out;
}

const root = process.argv[2];
const files = execFileSync("git", ["ls-files", "*.rs"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
const counts = new Map();
const declared = new Map();
const decls = [];
for (const path of files) {
  const toks = lex(fs.readFileSync(`${root}/${path}`, "utf8"));
  for (const tk of toks) if (tk.t === "id") counts.set(tk.v, (counts.get(tk.v) ?? 0) + 1);
  const source = !NON_SOURCE.test(path);
  const stack = [];
  let pending = null;
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.t === "p" && tk.v === "{") { stack.push(pending ?? "other"); pending = null; continue; }
    if (tk.t === "p" && tk.v === "}") { stack.pop(); continue; }
    if (tk.t === "p" && tk.v === ";") { pending = null; continue; }
    if (tk.t !== "id") continue;
    if (tk.v === "mod" && toks[k + 1]?.t === "id") { pending = /^tests?$/.test(toks[k + 1].v) ? "testmod" : "mod"; continue; }
    if (tk.v === "impl" && toks[k - 1]?.v !== "&" && !(toks[k - 1]?.v === "(" || toks[k - 1]?.v === ",")) {
      let j = k + 1, angle = 0, isFor = false;
      for (; j < toks.length && !(toks[j].v === "{" && angle === 0) && toks[j].v !== ";"; j++) {
        if (toks[j].v === "<") angle++; else if (toks[j].v === ">" && toks[j - 1]?.v !== "-") angle--;
        else if (toks[j].v === "for" && angle === 0) isFor = true;
        else if (toks[j].v === "where" && angle === 0) break;
      }
      pending = isFor ? "traitimpl" : "impl";
      continue;
    }
    if (tk.v === "trait" && toks[k + 1]?.t === "id") pending = "trait";
    if (!ITEM.has(tk.v) || toks[k + 1]?.t !== "id") continue;
    const nameTok = toks[k + 1];
    if (tk.v === "fn" && pending == null) pending = "fnbody";
    if (tk.v === "const" && toks[k + 1].v === "fn") continue;
    const enclosing = stack.filter((s) => s !== "mod");
    const inTest = stack.includes("testmod");
    const topLevel = enclosing.length === 0;
    const method = tk.v === "fn" && enclosing.length === 1 && enclosing[0] === "impl";
    if (!source || inTest || !(topLevel || method)) continue;
    declared.set(nameTok.v, (declared.get(nameTok.v) ?? 0) + 1);
    const d = { path, name: nameTok.v, line: nameTok.line, kind: tk.v === "fn" ? (method ? "method" : "function") : tk.v, topLevel };
    if (tk.v === "fn" && topLevel) {
      let j = k + 2, generic = toks[j]?.v === "<";
      while (j < toks.length && toks[j].v !== "(") j++;
      let depth = 0, params = 0, any = false, self = false;
      for (j++; j < toks.length; j++) {
        const v = toks[j].v;
        if (v === "(" || v === "<" || v === "[") depth++;
        else if ((v === ")" || v === "]" || (v === ">" && toks[j - 1]?.v !== "-")) && depth > 0) depth--;
        else if (v === ")" && depth === 0) break;
        else if (v === "," && depth === 0) { params++; any = false; continue; }
        if (v === "self") self = true;
        any = true;
      }
      d.params = params + (any ? 1 : 0);
      d.plainParams = !generic && !self;
    }
    decls.push(d);
  }
}
for (const d of decls) d.refs = (counts.get(d.name) ?? 0) - (declared.get(d.name) ?? 0);
process.stdout.write(JSON.stringify({ declarations: decls, names: [...counts.keys()].sort() }));
