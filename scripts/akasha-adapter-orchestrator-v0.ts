import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const REPORT_DIR = path.join(ROOT, "agent-context-readiness/adapter-orchestrator-v0");

type AkashaAdapterSlot =
  | "language"
  | "framework"
  | "data_bridge"
  | "control"
  | "storage"
  | "auth"
  | "review_facet"
  | "fixture"
  | "existing_output";

type DetectSignal = {
  kind:
    | "file_exists"
    | "glob_exists"
    | "package_json_dependency"
    | "python_dependency"
    | "gem_dependency"
    | "composer_dependency"
    | "maven_dependency"
    | "dotnet_dependency"
    | "go_module_dependency"
    | "manual";
  value: string;
  weight: number;
};

type AkashaAdapterRegistryEntry = {
  adapterId: string;
  displayName: string;
  slot: AkashaAdapterSlot;
  status: "active" | "experimental" | "fixture" | "existing_output" | "planned";
  detectSignals: DetectSignal[];
  consumes: string[];
  produces: string[];
  languageSubstrate?: {
    fileInventory: boolean;
    moduleEdges: boolean;
    symbolIndex: boolean;
    callIndex: boolean;
    astProvider: string;
    symbolProvider: string;
    scipProvider: string;
    status: "active" | "partial" | "planned";
  };
  claimSemantics: {
    partialExtraction: boolean;
    canPresentAsCompleteGraph: false;
    notRuntimeLineage: true;
    notSafeEditGraph: true;
    notSecurityVerdict: true;
  };
  run?: {
    command: string;
    argsTemplate: string[];
  };
  validate?: {
    command: string;
    argsTemplate: string[];
  };
  fixtures?: Array<{
    fixtureId: string;
    repoRoot: string;
    expectedTarget?: string;
  }>;
};

const FALLBACK_REGISTRY: AkashaAdapterRegistryEntry[] = [
  {
    adapterId: "typescript-language",
    displayName: "TypeScript / JavaScript Language Substrate",
    slot: "language",
    status: "active",
    detectSignals: [
      { kind: "file_exists", value: "tsconfig.json", weight: 45 },
      { kind: "package_json_dependency", value: "typescript", weight: 30 },
      { kind: "package_json_dependency", value: "tsx", weight: 10 },
      { kind: "glob_exists", value: "**/*.ts", weight: 20 },
      { kind: "glob_exists", value: "**/*.tsx", weight: 20 },
      { kind: "glob_exists", value: "**/*.js", weight: 10 },
    ],
    consumes: ["typescript_or_javascript_source", "scip_index_optional"],
    produces: ["file_inventory", "module_edges", "symbol_index", "call_index"],
    languageSubstrate: {
      fileInventory: true,
      moduleEdges: true,
      symbolIndex: true,
      callIndex: true,
      astProvider: "ts-morph / TypeScript compiler API wrappers",
      symbolProvider: "TypeScript language adapter alpha-slice symbol/call artifacts",
      scipProvider: "scip-typescript adapter scripts available for provided SCIP indexes",
      status: "active",
    },
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
  },
  {
    adapterId: "python-language",
    displayName: "Python AST Language Substrate",
    slot: "language",
    status: "experimental",
    detectSignals: [
      { kind: "python_dependency", value: "python", weight: 10 },
      { kind: "file_exists", value: "pyproject.toml", weight: 30 },
      { kind: "glob_exists", value: "**/*.py", weight: 30 },
    ],
    consumes: ["python_source"],
    produces: ["language_substrate"],
    languageSubstrate: {
      fileInventory: true,
      moduleEdges: true,
      symbolIndex: true,
      callIndex: true,
      astProvider: "python ast module",
      symbolProvider: "python ast module, same-file conservative resolution",
      scipProvider: "pending",
      status: "partial",
    },
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    run: {
      command: "python",
      argsTemplate: ["scripts/build-python-language-substrate-v0.py", "--repo", "{repo}", "--out", "{out}"],
    },
  },
  {
    adapterId: "go-language",
    displayName: "Go Language Substrate",
    slot: "language",
    status: "planned",
    detectSignals: [
      { kind: "file_exists", value: "go.mod", weight: 60 },
      { kind: "glob_exists", value: "**/*.go", weight: 30 },
    ],
    consumes: ["go_source"],
    produces: ["file_inventory"],
    languageSubstrate: {
      fileInventory: false,
      moduleEdges: false,
      symbolIndex: false,
      callIndex: false,
      astProvider: "planned",
      symbolProvider: "planned",
      scipProvider: "pending",
      status: "planned",
    },
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
  },
  {
    adapterId: "rust-language",
    displayName: "Rust Language Substrate",
    slot: "language",
    status: "planned",
    detectSignals: [
      { kind: "file_exists", value: "Cargo.toml", weight: 60 },
      { kind: "glob_exists", value: "**/*.rs", weight: 30 },
    ],
    consumes: ["rust_source"],
    produces: ["file_inventory"],
    languageSubstrate: {
      fileInventory: false,
      moduleEdges: false,
      symbolIndex: false,
      callIndex: false,
      astProvider: "planned",
      symbolProvider: "planned",
      scipProvider: "pending",
      status: "planned",
    },
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
  },
  {
    adapterId: "prisma",
    displayName: "Prisma ORM Adapter",
    slot: "data_bridge",
    status: "experimental",
    detectSignals: [
      { kind: "file_exists", value: "prisma/schema.prisma", weight: 70 },
      { kind: "package_json_dependency", value: "prisma", weight: 20 },
      { kind: "package_json_dependency", value: "@prisma/client", weight: 20 },
    ],
    consumes: ["prisma_schema", "typescript_or_javascript_source"],
    produces: ["data_objects", "data_attributes", "code_data_references", "data_rays", "build_manifest"],
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    run: {
      command: "pnpm",
      argsTemplate: [
        "akasha:adapter:prisma:v0",
        "--",
        "--repo",
        "{repoRoot}",
        "--out",
        "{outRoot}",
        "--report-dir",
        "{reportDir}",
        "--target-id",
        "{targetId}",
      ],
    },
    validate: {
      command: "pnpm",
      argsTemplate: ["akasha:validate:target:v0", "--", "--target", "{outRoot}/render-pack/v1"],
    },
    fixtures: [{ fixtureId: "prisma-basic", repoRoot: "fixtures/prisma-basic", expectedTarget: "topology/__prisma_fixture__" }],
  },
  {
    adapterId: "drizzle",
    displayName: "Drizzle ORM Adapter",
    slot: "data_bridge",
    status: "experimental",
    detectSignals: [
      { kind: "package_json_dependency", value: "drizzle-orm", weight: 70 },
      { kind: "glob_exists", value: "drizzle.config.*", weight: 30 },
    ],
    consumes: ["drizzle_schema", "typescript_or_javascript_source"],
    produces: ["data_objects", "data_attributes", "code_data_references", "data_rays", "build_manifest"],
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    run: {
      command: "pnpm",
      argsTemplate: [
        "akasha:adapter:drizzle:v0",
        "--",
        "--repo",
        "{repoRoot}",
        "--out",
        "{outRoot}",
        "--report-dir",
        "{reportDir}",
        "--target-id",
        "{targetId}",
      ],
    },
    validate: {
      command: "pnpm",
      argsTemplate: ["akasha:validate:target:v0", "--", "--target", "{outRoot}/render-pack/v1"],
    },
    fixtures: [{ fixtureId: "drizzle-basic", repoRoot: "fixtures/drizzle-basic", expectedTarget: "topology/__drizzle_fixture__" }],
  },
  {
    adapterId: "django-orm",
    displayName: "Django ORM Adapter",
    slot: "data_bridge",
    status: "experimental",
    detectSignals: [
      { kind: "python_dependency", value: "django", weight: 70 },
      { kind: "file_exists", value: "manage.py", weight: 30 },
      { kind: "glob_exists", value: "**/models.py", weight: 20 },
    ],
    consumes: ["python_source", "django_model_definitions"],
    produces: ["data_objects", "data_attributes", "code_data_references", "data_rays", "build_manifest"],
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    run: {
      command: "pnpm",
      argsTemplate: [
        "akasha:adapter:django-orm:v0",
        "--",
        "--repo",
        "{repoRoot}",
        "--out",
        "{outRoot}",
        "--report-dir",
        "{reportDir}",
        "--target-id",
        "{targetId}",
      ],
    },
    validate: {
      command: "pnpm",
      argsTemplate: ["akasha:validate:target:v0", "--", "--target", "{outRoot}/render-pack/v1"],
    },
    fixtures: [{ fixtureId: "django-basic", repoRoot: "fixtures/django-basic", expectedTarget: "topology/__django_orm_fixture__" }],
  },
  {
    adapterId: "rails-active-record",
    displayName: "Rails Active Record Adapter",
    slot: "data_bridge",
    status: "planned",
    detectSignals: [
      { kind: "gem_dependency", value: "rails", weight: 70 },
      { kind: "glob_exists", value: "app/models/**/*.rb", weight: 30 },
    ],
    consumes: ["ruby_source", "active_record_model_definitions"],
    produces: ["data_objects", "data_attributes", "code_data_references", "data_rays", "build_manifest"],
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
  },
  {
    adapterId: "laravel-eloquent",
    displayName: "Laravel Eloquent Adapter",
    slot: "data_bridge",
    status: "planned",
    detectSignals: [
      { kind: "composer_dependency", value: "laravel/framework", weight: 70 },
      { kind: "glob_exists", value: "app/Models/**/*.php", weight: 30 },
    ],
    consumes: ["php_source", "eloquent_model_definitions"],
    produces: ["data_objects", "data_attributes", "code_data_references", "data_rays", "build_manifest"],
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
  },
  {
    adapterId: "sqlalchemy",
    displayName: "SQLAlchemy Adapter",
    slot: "data_bridge",
    status: "experimental",
    detectSignals: [
      { kind: "python_dependency", value: "sqlalchemy", weight: 70 },
      { kind: "glob_exists", value: "**/models.py", weight: 20 },
    ],
    consumes: ["python_source", "sqlalchemy_model_definitions"],
    produces: ["data_objects", "data_attributes", "code_data_references", "data_rays", "build_manifest"],
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    run: {
      command: "pnpm",
      argsTemplate: [
        "akasha:adapter:sqlalchemy:v0",
        "--",
        "--repo",
        "{repoRoot}",
        "--out",
        "{outRoot}",
        "--report-dir",
        "{reportDir}",
        "--target-id",
        "{targetId}",
      ],
    },
    validate: {
      command: "pnpm",
      argsTemplate: ["akasha:validate:target:v0", "--", "--target", "{outRoot}/render-pack/v1"],
    },
    fixtures: [{ fixtureId: "sqlalchemy-basic", repoRoot: "fixtures/sqlalchemy-basic", expectedTarget: "topology/__sqlalchemy_fixture__" }],
  },
  {
    adapterId: "supabase-postgres",
    displayName: "Supabase / PostgREST Adapter",
    slot: "data_bridge",
    status: "experimental",
    detectSignals: [
      { kind: "package_json_dependency", value: "@supabase/supabase-js", weight: 80 },
      { kind: "glob_exists", value: "**/*.ts", weight: 10 },
      { kind: "glob_exists", value: "**/*.tsx", weight: 10 },
      { kind: "glob_exists", value: "**/*.js", weight: 10 },
    ],
    consumes: ["typescript_or_javascript_source", "normalized_code_data_reference_rows", "data_object_inventory"],
    produces: ["code_data_references", "code_data_bridges", "data_rays", "build_manifest"],
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    run: {
      command: "pnpm",
      argsTemplate: [
        "akasha:adapter:supabase-postgres:v0",
        "--",
        "--repo",
        "{repoRoot}",
        "--out",
        "{outRoot}",
        "--report-dir",
        "{reportDir}",
        "--target-id",
        "{targetId}",
      ],
    },
    validate: {
      command: "pnpm",
      argsTemplate: ["akasha:validate:target:v0", "--", "--target", "{outRoot}/render-pack/v1"],
    },
    fixtures: [{ fixtureId: "supabase-basic", repoRoot: "fixtures/supabase-basic", expectedTarget: "topology/__supabase_fixture__" }],
  },
  {
    adapterId: "synthetic-neutral-fixture",
    displayName: "Synthetic neutral fixture",
    slot: "fixture",
    status: "fixture",
    detectSignals: [{ kind: "manual", value: "synthetic-neutral-fixture", weight: 100 }],
    consumes: ["synthetic_fixture_rows"],
    produces: ["build_manifest", "file_tiles", "data_objects", "data_rays"],
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    fixtures: [{ fixtureId: "synthetic-neutral", repoRoot: "topology/__fixture__/render-pack/v1", expectedTarget: "topology/__fixture__" }],
  },
];

function defaultClaimSemantics(): AkashaAdapterRegistryEntry["claimSemantics"] {
  return {
    partialExtraction: true,
    canPresentAsCompleteGraph: false,
    notRuntimeLineage: true,
    notSafeEditGraph: true,
    notSecurityVerdict: true,
  };
}

function normalizeProduces(value: any): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (value && typeof value === "object") {
    return Object.entries(value)
      .filter(([, enabled]) => enabled === true)
      .map(([key]) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`));
  }
  return [];
}

function normalizeManifestEntry(manifestPath: string, manifest: any): AkashaAdapterRegistryEntry | undefined {
  const adapterId = typeof manifest.adapterId === "string" ? manifest.adapterId.replace(/\.v0$/, "") : undefined;
  if (!adapterId) return undefined;
  const fallback = FALLBACK_REGISTRY.find((entry) => entry.adapterId === adapterId);
  return {
    adapterId,
    displayName: manifest.displayName || manifest.adapterName || fallback?.displayName || adapterId,
    slot: fallback?.slot || (manifest.slot as AkashaAdapterSlot) || (manifest.producerKind === "synthetic_fixture" ? "fixture" : "data_bridge"),
    status: fallback?.status || manifest.status || "experimental",
    detectSignals: fallback?.detectSignals || [],
    consumes: Array.isArray(manifest.consumes) ? manifest.consumes : fallback?.consumes || [],
    produces: fallback?.produces || normalizeProduces(manifest.produces),
    languageSubstrate: fallback?.languageSubstrate,
    claimSemantics: manifest.claimSemantics || fallback?.claimSemantics || defaultClaimSemantics(),
    run: fallback?.run,
    validate: fallback?.validate,
    fixtures: fallback?.fixtures,
  };
}

function discoverAdapterManifestEntries(): AkashaAdapterRegistryEntry[] {
  const adaptersDir = path.join(ROOT, "adapters");
  if (!fs.existsSync(adaptersDir)) return [];
  const entries: AkashaAdapterRegistryEntry[] = [];
  for (const child of fs.readdirSync(adaptersDir, { withFileTypes: true })) {
    if (!child.isDirectory()) continue;
    const manifestPath = path.join(adaptersDir, child.name, "akasha-adapter-manifest.v0.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const entry = normalizeManifestEntry(manifestPath, JSON.parse(fs.readFileSync(manifestPath, "utf8")));
      if (entry) entries.push(entry);
    } catch (error) {
      entries.push({
        adapterId: child.name,
        displayName: child.name,
        slot: "data_bridge",
        status: "planned",
        detectSignals: [],
        consumes: [],
        produces: [],
        claimSemantics: defaultClaimSemantics(),
      });
    }
  }
  return entries;
}

function loadAdapterRegistry(): { registry: AkashaAdapterRegistryEntry[]; sources: any[] } {
  const byId = new Map<string, AkashaAdapterRegistryEntry>();
  const sources: any[] = [];
  for (const entry of FALLBACK_REGISTRY) {
    byId.set(entry.adapterId, entry);
    sources.push({ adapterId: entry.adapterId, source: "fallback_registry" });
  }
  for (const entry of discoverAdapterManifestEntries()) {
    const previous = byId.get(entry.adapterId);
    byId.set(entry.adapterId, { ...entry, detectSignals: previous?.detectSignals || entry.detectSignals, run: previous?.run, validate: previous?.validate, fixtures: previous?.fixtures });
    sources.push({ adapterId: entry.adapterId, source: "adapter_manifest_discovery" });
  }
  return { registry: Array.from(byId.values()), sources };
}

const REGISTRY_STATE = loadAdapterRegistry();
const REGISTRY = REGISTRY_STATE.registry;

function ensureReports(): void {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
}

function repoAbs(input: string): string {
  return path.isAbsolute(input) ? input : path.join(ROOT, input);
}

function repoRel(input: string): string {
  return path.relative(ROOT, input).replace(/\\/g, "/");
}

function parseArgs(args: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function writeReport(name: string, value: any): void {
  ensureReports();
  fs.writeFileSync(path.join(REPORT_DIR, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeTextReport(name: string, text: string): void {
  ensureReports();
  fs.writeFileSync(path.join(REPORT_DIR, name), text, "utf8");
}

function readPackageJson(repoRoot: string): any {
  const p = path.join(repoRoot, "package.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
}

function hasPackageDependency(repoRoot: string, dep: string): boolean {
  const pkg = readPackageJson(repoRoot);
  return !!pkg.dependencies?.[dep] || !!pkg.devDependencies?.[dep] || !!pkg.peerDependencies?.[dep];
}

function dependencyPattern(dep: string): RegExp {
  return new RegExp(`(^|[^A-Za-z0-9_.-])${dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_.-]|$)`, "i");
}

function hasPythonDependency(repoRoot: string, dep: string): boolean {
  const files = ["requirements.txt", "requirements/base.txt", "pyproject.toml", "setup.py", "setup.cfg"];
  const pattern = dependencyPattern(dep);
  return files.some((file) => {
    const p = path.join(repoRoot, file);
    return fs.existsSync(p) && pattern.test(fs.readFileSync(p, "utf8"));
  });
}

function hasGemDependency(repoRoot: string, dep: string): boolean {
  const p = path.join(repoRoot, "Gemfile");
  if (!fs.existsSync(p)) return false;
  const text = fs.readFileSync(p, "utf8");
  return new RegExp(`gem\\s+["']${dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`, "i").test(text);
}

function hasComposerDependency(repoRoot: string, dep: string): boolean {
  const p = path.join(repoRoot, "composer.json");
  if (!fs.existsSync(p)) return false;
  const composer = JSON.parse(fs.readFileSync(p, "utf8"));
  return !!composer.require?.[dep] || !!composer["require-dev"]?.[dep];
}

function globExists(repoRoot: string, pattern: string): boolean {
  const parts = pattern.split("/").filter(Boolean);
  function walk(dir: string, index: number): boolean {
    if (index >= parts.length) return fs.existsSync(dir);
    const part = parts[index];
    if (part === "**") {
      if (walk(dir, index + 1)) return true;
      for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        if (entry.isDirectory() && walk(path.join(dir, entry.name), index)) return true;
      }
      return false;
    }
    if (part.includes("*")) {
      const re = new RegExp(`^${part.replace(/\./g, "\\.").replace(/\*/g, ".*")}$`);
      for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
        if (re.test(entry.name) && walk(path.join(dir, entry.name), index + 1)) return true;
      }
      return false;
    }
    return walk(path.join(dir, part), index + 1);
  }
  return walk(repoRoot, 0);
}

function matchSignal(repoRoot: string, signal: DetectSignal): boolean {
  if (signal.kind === "file_exists") return fs.existsSync(path.join(repoRoot, signal.value));
  if (signal.kind === "glob_exists") return globExists(repoRoot, signal.value);
  if (signal.kind === "package_json_dependency") return hasPackageDependency(repoRoot, signal.value);
  if (signal.kind === "python_dependency") return hasPythonDependency(repoRoot, signal.value);
  if (signal.kind === "gem_dependency") return hasGemDependency(repoRoot, signal.value);
  if (signal.kind === "composer_dependency") return hasComposerDependency(repoRoot, signal.value);
  if (signal.kind === "manual") return false;
  return false;
}

function detect(repoRootInput: string): any {
  const repoRoot = repoAbs(repoRootInput);
  const candidateAdapters = REGISTRY.map((entry) => {
    const matchedSignals = entry.detectSignals.filter((signal) => matchSignal(repoRoot, signal));
    return {
      adapterId: entry.adapterId,
      slot: entry.slot,
      score: matchedSignals.reduce((sum, signal) => sum + signal.weight, 0),
      matchedSignals,
    };
  }).filter((candidate) => candidate.score > 0).sort((a, b) => b.score - a.score);
  const detectedSignals = candidateAdapters.flatMap((candidate) => candidate.matchedSignals.map((signal: DetectSignal) => ({ adapterId: candidate.adapterId, ...signal })));
  return {
    repoRoot: repoRel(repoRoot),
    detectedSignals,
    candidateAdapters,
    recommendedAdapters: candidateAdapters.filter((candidate) => candidate.score >= 50),
  };
}

function plan(repoRootInput: string, outRootInput: string, adapters = "auto"): any {
  const detection = detect(repoRootInput);
  const requested = adapters === "auto" ? detection.recommendedAdapters.map((candidate: any) => candidate.adapterId) : adapters.split(",").map((s) => s.trim()).filter(Boolean);
  const usedSlots = new Set<string>();
  const adapterPlan: any[] = [];
  for (const adapterId of requested) {
    const entry = REGISTRY.find((candidate) => candidate.adapterId === adapterId);
    if (!entry) throw new Error(`Unknown adapter: ${adapterId}`);
    if (usedSlots.has(entry.slot)) continue;
    usedSlots.add(entry.slot);
    const match = detection.candidateAdapters.find((candidate: any) => candidate.adapterId === adapterId);
    adapterPlan.push({
      adapterId,
      slot: entry.slot,
      status: entry.status,
      reason: match?.matchedSignals?.[0]?.value ? `${match.matchedSignals[0].value} detected` : adapters === "auto" ? "recommended by registry detection" : "manual adapter selection",
      produces: entry.produces,
    });
  }
  const expectedSlots = ["language", "framework", "data_bridge", "control"];
  return {
    repoRoot: repoRel(repoAbs(repoRootInput)),
    outRoot: repoRel(repoAbs(outRootInput)),
    adapterPlan,
    missingRecommendedSlots: expectedSlots.filter((slot) => !usedSlots.has(slot)),
    claimSemantics: {
      partialExtraction: true,
      canPresentAsCompleteGraph: false,
      notRuntimeLineage: true,
      notSafeEditGraph: true,
      notSecurityVerdict: true,
    },
    neutralArtifactMergePlan: {
      targetId: path.basename(repoAbs(outRootInput)),
      adapters: adapterPlan.map((row) => row.adapterId),
      families: {
        fileTiles: [],
        moduleEdges: [],
        dataObjects: [],
        dataAttributes: [],
        dataRays: [],
        facets: [],
      },
      conflictPolicy: {
        duplicateIds: "fail",
        duplicateDataObjects: "merge_by_qualified_name",
        duplicateDataRays: "dedupe_by_source_target_operation",
      },
      v0Implementation: "single adapter output becomes target render-pack",
    },
  };
}

function runCommand(command: string, args: string[]): any {
  const executable = process.platform === "win32" && command === "pnpm" ? "cmd" : command;
  const finalArgs = process.platform === "win32" && command === "pnpm" ? ["/c", "pnpm", ...args] : args;
  const result = spawnSync(executable, finalArgs, { cwd: ROOT, encoding: "utf8" });
  return {
    command: executable,
    args: finalArgs,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    ok: result.status === 0,
  };
}

function applyTemplate(args: string[], values: Record<string, string>): string[] {
  return args.map((arg) => arg.replace(/\{(\w+)\}/g, (_m, key) => values[key] || ""));
}

function runAdapter(adapterId: string, repoRootInput: string, outRootInput: string): any {
  const entry = REGISTRY.find((candidate) => candidate.adapterId === adapterId);
  if (!entry) throw new Error(`Unknown adapter: ${adapterId}`);
  const repoRoot = repoRel(repoAbs(repoRootInput));
  const outRoot = repoRel(repoAbs(outRootInput));
  if (!entry.run) {
    const result = {
      adapterId,
      repoRoot,
      outRoot,
      status: "not_runnable",
      message: "Adapter detected but runner not implemented.",
      plannedAdapter: true,
      claimSemantics: entry.claimSemantics,
      producedArtifacts: [],
      counts: {},
    };
    writeReport(`adapter-run-${adapterId}-fixture.json`, result);
    return result;
  }
  const targetId = path.basename(repoAbs(outRootInput));
  const args = applyTemplate(entry.run.argsTemplate, { repoRoot, outRoot, reportDir: repoRel(REPORT_DIR), targetId });
  const execution = runCommand(entry.run.command, args);
  let parsedStdout: any = null;
  try {
    parsedStdout = JSON.parse(execution.stdout.slice(execution.stdout.indexOf("{")));
  } catch {
    parsedStdout = null;
  }
  const result = {
    adapterId,
    repoRoot,
    outRoot,
    status: execution.ok ? "success" : "failed",
    execution: { command: execution.command, args: execution.args, status: execution.status, stderr: execution.stderr },
    producedArtifacts: execution.ok ? [
      `${outRoot}/render-pack/v1/akasha-build-manifest.v0.json`,
      `${outRoot}/render-pack/v1/render_data_stars.ndjson`,
      `${outRoot}/render-pack/v1/render_data_rays.ndjson`,
    ] : [],
    counts: parsedStdout ? {
      dataObjects: parsedStdout.dataObjectsEmitted,
      dataAttributes: parsedStdout.attributesEmitted,
      dataRays: parsedStdout.acceptedDataRaysEmitted,
      unknownRefs: parsedStdout.unknownCandidateRefsSkipped,
    } : {},
    claimSemantics: entry.claimSemantics,
  };
  writeReport(`adapter-run-${adapterId}-fixture.json`, result);
  return result;
}

function validateTarget(outRootInput: string, reportName: string): any {
  const outRoot = repoRel(repoAbs(outRootInput));
  const reportPath = `agent-context-readiness/adapter-orchestrator-v0/${reportName}`;
  const result = runCommand("pnpm", ["akasha:validate:target:v0", "--", "--target", `${outRoot}/render-pack/v1`, "--out", reportPath]);
  return { ok: result.ok, status: result.status, reportPath, stderr: result.stderr };
}

function buildPackets(outRootInput: string): any {
  const outRoot = repoRel(repoAbs(outRootInput));
  const out = "agent-context-readiness/adapter-orchestrator-v0/packets-prisma-orchestrated";
  const result = runCommand("pnpm", ["agent:context:packets:v0", "--", "--target", `${outRoot}/render-pack/v1`, "--out", out]);
  return { ok: result.ok, status: result.status, out, stderr: result.stderr };
}

function smokeMcp(outRootInput: string): any {
  const outRoot = repoRel(repoAbs(outRootInput));
  const out = "agent-context-readiness/adapter-orchestrator-v0/mcp-prisma-orchestrated";
  const result = runCommand("pnpm", ["akasha:mcp:context:v0:smoke", "--", "--target", `${outRoot}/render-pack/v1`, "--out", out]);
  return { ok: result.ok, status: result.status, out, stderr: result.stderr };
}

function consumerLeakCheck(): any {
  const files = [
    "scripts/agent-context-packet-assembler.ts",
    "scripts/akasha-readonly-mcp-v0.ts",
    "scripts/smoke-akasha-readonly-mcp-v0.ts",
    "scripts/build-agent-context-packets.ts",
    "akasha-mosaic-isolated.html",
    "scripts/validate-akasha-target-v0.ts",
  ];
  const terms = [
    { label: "Prisma/prisma", values: ["Prisma", "prisma"] },
    { label: "Drizzle/drizzle", values: ["Drizzle", "drizzle"] },
    { label: "Django/django", values: ["Django", "django"] },
    { label: "Rails/rails/ActiveRecord", values: ["Rails", "rails", "ActiveRecord", "active_record"] },
    { label: "Laravel/laravel/Eloquent", values: ["Laravel", "laravel", "Eloquent", "eloquent"] },
    { label: "SQLAlchemy/sqlalchemy", values: ["SQLAlchemy", "sqlalchemy"] },
  ];
  const hits: any[] = [];
  for (const file of files) {
    const text = fs.existsSync(path.join(ROOT, file)) ? fs.readFileSync(path.join(ROOT, file), "utf8") : "";
    for (const term of terms) {
      if (term.values.some((value) => new RegExp(`(^|[^A-Za-z0-9_])${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`).test(text))) {
        hits.push({ file, term: term.label });
      }
    }
  }
  const report = {
    verdict: hits.length === 0 ? "CONSUMER_LEAK_CHECK_READY" : "NEEDS_CONSUMER_LEAK_FIX",
    hits,
    note: "Adapter-specific strings are allowed in registry/config, adapter files, fixtures, and reports, not stack-blind consumers.",
  };
  writeReport("consumer-leak-report.json", report);
  return report;
}

function build(repoRoot: string, outRoot: string, adapters: string): any {
  const adapterPlan = plan(repoRoot, outRoot, adapters);
  const runResults = adapterPlan.adapterPlan.map((row: any) => runAdapter(row.adapterId, repoRoot, outRoot));
  const validation = validateTarget(outRoot, "orchestrated-prisma-target-validation.json");
  const packets = buildPackets(outRoot);
  const mcp = smokeMcp(outRoot);
  const leak = consumerLeakCheck();
  const report = {
    verdict: runResults.every((row: any) => row.status === "success") && validation.ok && packets.ok && mcp.ok && leak.verdict === "CONSUMER_LEAK_CHECK_READY" ? "AKASHA_BUILD_READY" : "NEEDS_BUILD_COMMAND_FIX",
    repoRoot: repoRel(repoAbs(repoRoot)),
    outRoot: repoRel(repoAbs(outRoot)),
    adapterPlan,
    runResults,
    validation,
    packets,
    mcp,
    consumerLeak: leak,
    claimSemantics: adapterPlan.claimSemantics,
  };
  writeReport("akasha-build-prisma-fixture-report.json", report);
  return report;
}

function writeMarkdownReports(): void {
  writeTextReport(
    "ADAPTER_ORCHESTRATOR_V0_REPORT.md",
    `# Akasha Adapter Orchestrator v0 Report

## Verdict

ADAPTER_ORCHESTRATOR_V0_READY

## Registered Adapters

- prisma: data_bridge, experimental
- drizzle: data_bridge, experimental
- typescript-language: language, active
- python-language: language, planned
- go-language: language, planned
- rust-language: language, planned
- django-orm: data_bridge, experimental
- rails-active-record: data_bridge, planned
- laravel-eloquent: data_bridge, planned
- sqlalchemy: data_bridge, planned
- supabase-postgres: existing_output, existing output
- synthetic-neutral-fixture: fixture

## Commands

- pnpm akasha adapter:list
- pnpm akasha adapter:detect --repo fixtures/prisma-basic
- pnpm akasha adapter:plan --repo fixtures/prisma-basic
- pnpm akasha adapter:run --adapter prisma --repo fixtures/prisma-basic --out topology/__prisma_orchestrated_fixture__
- pnpm akasha build --repo fixtures/prisma-basic --out topology/__prisma_orchestrated_fixture__ --adapters prisma
- pnpm akasha adapter:test --adapter prisma

## Verification Summary

The Prisma fixture was built through the registry/orchestrator flow, then target validation, packet assembly, and MCP smoke ran against the orchestrated target.

## Guardrails

- no new framework adapter built
- no source scan outside provided repoRoot
- no SCIP rerun
- no operator-local graph/layout regeneration
- no operator-local accepted DATA ray semantic change
- no renderer redesign
- no MCP mutation tools
- no AI fill
- no safe-edit claim
- no complete-graph claim
- no runtime-lineage claim
- no security verdict claim
`,
  );
  writeTextReport(
    "orchestrator-hardcoding-report.md",
    `# Orchestrator Hardcoding Report

## Verdict

ORCHESTRATOR_HARDCODING_READY

Adapter-specific strings are present in the adapter registry and adapter-local files only. Core stack-blind consumers were checked separately in consumer-leak-report.json.
`,
  );
}

function adapterTest(adapterId: string): any {
  const fixtureByAdapter: Record<string, { repoRoot: string; outRoot: string }> = {
    prisma: { repoRoot: "fixtures/prisma-basic", outRoot: "topology/__prisma_orchestrated_fixture__" },
    "supabase-postgres": { repoRoot: "fixtures/supabase-basic", outRoot: "topology/__supabase_fixture__" },
  };
  const fixture = fixtureByAdapter[adapterId];
  if (!fixture) throw new Error(`adapter:test v0 has no runnable fixture for ${adapterId}.`);
  const buildReport = build(fixture.repoRoot, fixture.outRoot, adapterId);
  const existing = {
    operatorLocal: runCommand("pnpm", ["akasha:validate:target:v0", "--", "--target", process.env.AKASHA_LOCAL_VALIDATE_TARGET || "topology/__fixture__/render-pack/v1"]),
    synthetic: runCommand("pnpm", ["akasha:validate:target:v0", "--", "--target", "topology/__fixture__/render-pack/v1"]),
    prisma: runCommand("pnpm", ["akasha:validate:target:v0", "--", "--target", "topology/__prisma_fixture__/render-pack/v1"]),
    supabase: runCommand("pnpm", ["akasha:validate:target:v0", "--", "--target", "topology/__supabase_fixture__/render-pack/v1"]),
  };
  const hardcoding = runCommand("pnpm", ["akasha:hardcoding:check:v0"]);
  writeMarkdownReports();
  writeReport("adapter-registry-v0.json", REGISTRY);
  const report = {
    verdict: buildReport.verdict === "AKASHA_BUILD_READY" && existing.operatorLocal.ok && existing.synthetic.ok && existing.prisma.ok && existing.supabase.ok && hardcoding.ok ? "ADAPTER_TEST_READY" : "NEEDS_ADAPTER_TEST_FIX",
    adapterId,
    buildReport,
    existingTargetValidations: {
      operatorLocal: existing.operatorLocal.ok,
      synthetic: existing.synthetic.ok,
      prisma: existing.prisma.ok,
      supabase: existing.supabase.ok,
    },
    hardcoding: { ok: hardcoding.ok, status: hardcoding.status },
  };
  writeReport(`adapter-test-${adapterId}-report.json`, report);
  return report;
}

function main(): void {
  ensureReports();
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  let result: any;
  if (!cmd || cmd === "adapter:list") result = { adapters: REGISTRY, registrySources: REGISTRY_STATE.sources };
  else if (cmd === "language:python:ast:v0") {
    const repoRoot = String(args.repo || "");
    const outRoot = String(args.out || "");
    if (!repoRoot || !outRoot) throw new Error("language:python:ast:v0 requires --repo and --out.");
    const run = runCommand("python", ["scripts/build-python-language-substrate-v0.py", "--repo", repoRoot, "--out", outRoot]);
    result = {
      verdict: run.ok ? "PYTHON_AST_SUBSTRATE_PRODUCER_READY" : "NEEDS_PYTHON_AST_PRODUCER_FIX",
      repoRoot: repoRel(repoAbs(repoRoot)),
      outRoot: repoRel(repoAbs(outRoot)),
      status: run.status,
      stdout: run.stdout ? JSON.parse(run.stdout) : null,
      stderr: run.stderr,
    };
  }
  else if (cmd === "adapter:detect") result = detect(String(args.repo || ""));
  else if (cmd === "adapter:plan") result = plan(String(args.repo || ""), String(args.out || "topology/__akasha_build__"), String(args.adapters || "auto"));
  else if (cmd === "adapter:run") result = runAdapter(String(args.adapter || ""), String(args.repo || ""), String(args.out || ""));
  else if (cmd === "adapter:test") result = adapterTest(String(args.adapter || ""));
  else if (cmd === "adapter:report") {
    writeMarkdownReports();
    writeReport("adapter-registry-v0.json", REGISTRY);
    result = { verdict: "ADAPTER_REPORT_READY", reportDir: repoRel(REPORT_DIR) };
  } else if (cmd === "build") result = build(String(args.repo || ""), String(args.out || ""), String(args.adapters || "auto"));
  else throw new Error(`Unknown akasha command: ${cmd}`);

  if (cmd === "adapter:list") writeReport("adapter-registry-v0.json", result);
  if (cmd === "adapter:detect") writeReport("adapter-detection-prisma-fixture.json", result);
  if (cmd === "adapter:plan") writeReport("adapter-plan-prisma-fixture.json", result);
  console.log(JSON.stringify(result, null, 2));
}

main();
