import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type SelectiveMode = "empty" | "docs-only" | "selective" | "full";

export interface SelectivePlan {
  mode: SelectiveMode;
  reason: string;
  changedFiles: string[];
  fallbackFiles: string[];
}

export const FULL_SUITE_EXACT_FILES: readonly string[] = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "tsconfig.tooling.json",
  ".nvmrc",
  "src/help.ts",
  "scripts/test-selective.ts",
  "scripts/check-npm-install.ts",
];

export const FULL_SUITE_PREFIXES: readonly string[] = [
  "src/bin/",
  "src/lib/",
  "test/fixtures/",
];

export const FULL_SUITE_PATTERNS: readonly RegExp[] = [
  /^tsconfig\..+\.json$/,
  /^(?:vitest|vite)\.config\.[^/]+$/,
];

export const DOCS_ONLY_EXACT_FILES: readonly string[] = [
  "LICENSE",
];

export const DOCS_ONLY_PREFIXES: readonly string[] = [
  "doc/",
  "docs/",
  "assets/",
];

export const DOCS_ONLY_PATTERNS: readonly RegExp[] = [
  /\.md$/i,
];

export function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function isFullSuiteFallback(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  if (FULL_SUITE_EXACT_FILES.includes(normalized)) {
    return true;
  }
  if (FULL_SUITE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  return FULL_SUITE_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isDocsOnlyFile(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  if (DOCS_ONLY_EXACT_FILES.includes(normalized)) {
    return true;
  }
  if (DOCS_ONLY_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  return DOCS_ONLY_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function classifyChanges(changedFiles: readonly string[]): SelectivePlan {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const raw of changedFiles) {
    const normalized = normalizeRepoPath(raw);
    if (normalized !== "" && !seen.has(normalized)) {
      seen.add(normalized);
      files.push(normalized);
    }
  }
  if (files.length === 0) {
    return {
      mode: "empty",
      reason: "no changed files",
      changedFiles: [],
      fallbackFiles: [],
    };
  }
  const fallbackFiles = files.filter((file) => isFullSuiteFallback(file));
  if (fallbackFiles.length > 0) {
    return {
      mode: "full",
      reason: `shared or core files changed: ${fallbackFiles.join(", ")}`,
      changedFiles: files,
      fallbackFiles,
    };
  }
  if (files.every((file) => isDocsOnlyFile(file))) {
    return {
      mode: "docs-only",
      reason: `docs-only diff (${files.length} file${files.length === 1 ? "" : "s"})`,
      changedFiles: files,
      fallbackFiles: [],
    };
  }
  return {
    mode: "selective",
    reason: `affected tests only (${files.length} changed file${files.length === 1 ? "" : "s"})`,
    changedFiles: files,
    fallbackFiles: [],
  };
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function resolveBin(root: string, name: string): string {
  const suffix = process.platform === "win32" ? ".cmd" : "";
  return join(root, "node_modules", ".bin", `${name}${suffix}`);
}

function runStep(command: string, args: string[], cwd: string): number {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) {
    process.stderr.write(`test:selective: failed to run ${command}: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

function runTypecheck(root: string): number {
  const tsc = resolveBin(root, "tsc");
  const srcStatus = runStep(tsc, ["-p", "tsconfig.json", "--noEmit"], root);
  if (srcStatus !== 0) {
    return srcStatus;
  }
  return runStep(tsc, ["-p", "tsconfig.tooling.json"], root);
}

function parseBaseRef(argv: readonly string[]): string {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--base" && argv[index + 1]) {
      return argv[index + 1]!;
    }
    if (arg?.startsWith("--base=")) {
      return arg.slice("--base=".length);
    }
  }
  return process.env.SELECTIVE_TEST_BASE ?? "origin/main";
}

function collectChangedFiles(baseRef: string, cwd: string): { mergeBase: string; files: string[] } | null {
  const mergeBaseResult = runGit(["merge-base", baseRef, "HEAD"], cwd);
  if (!mergeBaseResult.ok) {
    return null;
  }
  const mergeBase = mergeBaseResult.stdout.trim();
  if (mergeBase === "") {
    return null;
  }
  const tracked = runGit(["diff", "--name-only", mergeBase], cwd);
  const untracked = runGit(["ls-files", "--others", "--exclude-standard"], cwd);
  if (!tracked.ok || !untracked.ok) {
    return null;
  }
  const files = [
    ...tracked.stdout.split(/\r?\n/),
    ...untracked.stdout.split(/\r?\n/),
  ];
  return { mergeBase, files };
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const baseRef = parseBaseRef(argv);
  const vitest = resolveBin(root, "vitest");
  const diff = collectChangedFiles(baseRef, root);
  if (diff === null) {
    process.stdout.write(`test:selective: unable to resolve diff against ${baseRef}; falling back to full suite.\n`);
    const tcStatus = runTypecheck(root);
    if (tcStatus !== 0) {
      return tcStatus;
    }
    return runStep(vitest, ["run"], root);
  }

  const plan = classifyChanges(diff.files);
  if (plan.mode === "empty") {
    process.stdout.write(`test:selective: no changed files against ${baseRef}; skipping typecheck and tests.\n`);
    return 0;
  }
  if (plan.mode === "docs-only") {
    process.stdout.write(`test:selective: ${plan.reason}; skipping typecheck and tests.\n`);
    return 0;
  }
  if (plan.mode === "full") {
    process.stdout.write(`test:selective: full-suite fallback (${plan.reason}).\n`);
    const tcStatus = runTypecheck(root);
    if (tcStatus !== 0) {
      return tcStatus;
    }
    return runStep(vitest, ["run"], root);
  }

  process.stdout.write(`test:selective: ${plan.reason} (base ${baseRef} -> ${diff.mergeBase.slice(0, 12)}).\n`);
  const tcStatus = runTypecheck(root);
  if (tcStatus !== 0) {
    return tcStatus;
  }
  return runStep(vitest, ["run", "--changed", diff.mergeBase], root);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
