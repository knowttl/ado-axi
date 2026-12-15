import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const ROOT_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md"];
const DOC_DIRS = ["doc", "docs"];
const GATE_NAME = /(?<![\w/-])no-mistakes(?![\w-])/i;

function describesCurrentGate(line: string): boolean {
  return GATE_NAME.test(line);
}

function markdownUnder(dir: string, root = ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === join(root, "docs", "design") ? [] : markdownUnder(path, root);
    return /\.(md|mdx|markdown)$/i.test(entry.name) && !/^CHANGELOG(\.[^.]+)?$/i.test(entry.name) ? [path] : [];
  });
}

describe("merge gate description", () => {
  it("never names the retired gate in root instruction files, doc or docs", () => {
    const paths = [
      ...ROOT_FILES.map((file) => join(ROOT, file)).filter(existsSync),
      ...DOC_DIRS.map((dir) => join(ROOT, dir)).filter(existsSync).flatMap((dir) => markdownUnder(dir)),
    ];
    const offenders = paths.flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .flatMap((text, index) => (describesCurrentGate(text) ? [`${relative(ROOT, path)}:${index + 1}`] : [])),
    );
    if (existsSync(join(ROOT, ".no-mistakes.yaml"))) offenders.push(".no-mistakes.yaml");
    expect(offenders).toEqual([]);
  });

  it("flags current-gate assertions even when a line also contains historical wording", () => {
    expect(describesCurrentGate("After the old check was removed, push to no-mistakes to merge.")).toBe(true);
    expect(describesCurrentGate("Our legacy script was replaced; no-mistakes is the current gate.")).toBe(true);
    expect(describesCurrentGate("no-mistakes is the current gate for the legacy repo.")).toBe(true);
    expect(describesCurrentGate("no-mistakes was retired in 2025, but use `git push no-mistakes` for hotfixes.")).toBe(true);
    expect(describesCurrentGate("Once the build ran, push to the no-mistakes remote.")).toBe(true);
  });

  it("flags any gate-name mention without phrase or historical exceptions", () => {
    expect(describesCurrentGate("The retired no-mistakes gate is still the current gate.")).toBe(true);
    expect(describesCurrentGate("Merging requires `git push no-mistakes` to pass first.")).toBe(true);
    expect(describesCurrentGate("no-mistakes is the current gate for this repo.")).toBe(true);
    expect(describesCurrentGate("Run pnpm run test:selective before merge.")).toBe(false);
  });

  it("flags the gate name when preceded by a dot", () => {
    expect(describesCurrentGate(".no-mistakes.yaml")).toBe(true);
    expect(describesCurrentGate("Delete .no-mistakes.yaml from the repo.")).toBe(true);
    expect(describesCurrentGate("config.no-mistakes")).toBe(true);
    expect(describesCurrentGate("foo-no-mistakes")).toBe(false);
    expect(describesCurrentGate("docs/no-mistakes")).toBe(false);
  });

  it("scans .md, .mdx, and .markdown files in any case and skips only exact CHANGELOG files", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-docs-"));
    try {
      mkdirSync(join(dir, "nested"), { recursive: true });
      for (const file of [
        "guide.md",
        "UPPER.MD",
        "notes.markdown",
        "MIXED.Markdown",
        "CHANGELOG",
        "CHANGELOG.md",
        "CHANGELOG.mdx",
        "changelog.markdown",
        "CHANGELOG-notes.md",
        "changelog.old.md",
        "nested/CHANGELOG.MD",
        "nested/CHANGELOG-2025.markdown",
        "component.mdx",
        "UPPER.MDX",
        "readme.txt",
      ]) {
        writeFileSync(join(dir, file), "ok\n");
      }

      const found = markdownUnder(dir)
        .map((path) => relative(dir, path).replaceAll("\\", "/"))
        .sort();
      expect(found).toEqual([
        "CHANGELOG-notes.md",
        "MIXED.Markdown",
        "UPPER.MD",
        "UPPER.MDX",
        "changelog.old.md",
        "component.mdx",
        "guide.md",
        "nested/CHANGELOG-2025.markdown",
        "notes.markdown",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps docs/design excluded when scanning docs", () => {
    const root = mkdtempSync(join(tmpdir(), "gate-docs-root-"));
    try {
      mkdirSync(join(root, "docs", "design"), { recursive: true });
      writeFileSync(join(root, "docs", "guide.md"), "ok\n");
      writeFileSync(join(root, "docs", "design", "old-gate.md"), ".no-mistakes.yaml\n");

      const found = markdownUnder(join(root, "docs"), root)
        .map((path) => relative(root, path).replaceAll("\\", "/"))
        .sort();
      expect(found).toEqual(["docs/guide.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("full check script", () => {
  it("installs with the frozen lockfile before typecheck, build and tests", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.scripts["test:selective"]).toBe(
      "pnpm install --frozen-lockfile --ignore-scripts && pnpm run typecheck && pnpm run build && pnpm test",
    );
  });

  it("rejects skipped and todo cases discovered outside test/", () => {
    const root = mkdtempSync(join(tmpdir(), "gate-vitest-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "example.test.ts"), `
        describe.skipIf(true)("empty fixtures", () => {});
        describe("nested", () => {
          it.skip("unfinished", () => {});
          it.todo("planned");
        });
      `);
      const config = join(ROOT, "vitest.config.ts");
      const run = spawnSync(process.execPath, [
        join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--globals", "--root", root,
        ...(existsSync(config) ? ["--config", config] : []),
      ], { encoding: "utf8" });
      expect(run.status, run.stdout + run.stderr).toBe(1);
      expect(run.stderr).toContain("unfinished");
      expect(run.stderr).toContain("planned");
      expect(run.stderr).not.toContain("empty fixtures");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
