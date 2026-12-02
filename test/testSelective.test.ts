import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyChanges,
  collectChangedFiles,
  executeSelective,
  FULL_SUITE_EXACT_FILES,
  FULL_SUITE_PREFIXES,
  isDocsOnlyFile,
  isFullSuiteFallback,
  normalizeRepoPath,
} from "../scripts/test-selective.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

describe("test:selective classification", () => {
  it("treats an empty diff as empty", () => {
    expect(classifyChanges([])).toEqual({
      mode: "empty",
      reason: "no changed files",
      changedFiles: [],
      fallbackFiles: [],
    });
    expect(classifyChanges(["", "  "])).toMatchObject({ mode: "empty", changedFiles: [] });
  });

  it("normalizes path separators, leading dot-slash, and deduplicates", () => {
    expect(normalizeRepoPath(".\\src\\commands\\test.ts")).toBe("src/commands/test.ts");
    const plan = classifyChanges(["./src/commands/test.ts", "src/commands/test.ts"]);
    expect(plan.mode).toBe("selective");
    expect(plan.changedFiles).toEqual(["src/commands/test.ts"]);
  });

  it("skips tests for docs-only diffs", () => {
    const plan = classifyChanges([
      "README.md",
      "SKILL.md",
      "doc/wiki.md",
      "docs/AUDIT_READS.md",
      "assets/ado-axi-header.png",
      "LICENSE",
    ]);
    expect(plan.mode).toBe("docs-only");
    expect(plan.fallbackFiles).toEqual([]);
    expect(isDocsOnlyFile("CHANGELOG.md")).toBe(true);
    expect(isDocsOnlyFile("src/commands/test.ts")).toBe(false);
  });

  it("uses selective mode for leaf command and test files", () => {
    const plan = classifyChanges(["src/commands/test.ts", "README.md"]);
    expect(plan.mode).toBe("selective");
    expect(plan.fallbackFiles).toEqual([]);
    expect(classifyChanges(["test/testResults.test.ts"]).mode).toBe("selective");
    expect(classifyChanges(["test/example.spec.ts"]).mode).toBe("selective");
  });

  it.each(FULL_SUITE_EXACT_FILES)("falls back to full suite when %s changes", (file) => {
    expect(isFullSuiteFallback(file)).toBe(true);
    const plan = classifyChanges(["src/commands/test.ts", file]);
    expect(plan.mode).toBe("full");
    expect(plan.fallbackFiles).toEqual([file]);
  });

  it.each([
    "src/bin/ado-axi.ts",
    "src/lib/client.ts",
    "src/lib/writes.ts",
    "src/lib/config.ts",
    "scripts/test-selective.ts",
    "scripts/check-npm-install.ts",
    "scripts/release-notes.ts",
    "scripts/build.ts",
    "scripts/benchmark/bench.ts",
    "test/fixtures/no-network.ts",
    "test/fixtures/repo-admin-config.json",
    "test/helpers/cli.ts",
    "test/setup.ts",
    "test/utils/mock.ts",
    "tsconfig.extra.json",
    "vitest.config.ts",
    "vite.config.mts",
  ])("falls back to full suite for shared, helper, build-script, or config path %s", (file) => {
    expect(isFullSuiteFallback(file)).toBe(true);
    const plan = classifyChanges([file]);
    expect(plan.mode).toBe("full");
    expect(plan.fallbackFiles).toEqual([file]);
  });

  it("exports the expected shared directory prefixes", () => {
    expect(FULL_SUITE_PREFIXES).toEqual([
      "src/bin/",
      "src/lib/",
      "scripts/",
      "test/fixtures/",
      "test/helpers/",
    ]);
  });

  it("prefers full-suite fallback over docs-only when both are present", () => {
    const plan = classifyChanges(["README.md", "pnpm-lock.yaml"]);
    expect(plan.mode).toBe("full");
    expect(plan.fallbackFiles).toEqual(["pnpm-lock.yaml"]);
  });
});

describe("test:selective git diff and execution", () => {
  it("reports both endpoints when a fixture is moved to docs so full-suite fallback still triggers", () => {
    const dir = mkdtempSync(join(tmpdir(), "ado-axi-selective-"));
    tempDirs.push(dir);
    git(dir, "init", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "diff.renames", "true");
    mkdirSync(join(dir, "test", "fixtures"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    const content = "export const fixturePayload = 'unique content for rename detection';\n";
    writeFileSync(join(dir, "test", "fixtures", "moved.ts"), content);
    git(dir, "add", ".");
    git(dir, "commit", "-m", "init");

    renameSync(join(dir, "test", "fixtures", "moved.ts"), join(dir, "docs", "moved.md"));
    git(dir, "add", "-A");

    const diff = collectChangedFiles("main", dir);
    expect(diff).not.toBeNull();
    const plan = classifyChanges(diff!.files);
    expect(plan.changedFiles).toContain("test/fixtures/moved.ts");
    expect(plan.changedFiles).toContain("docs/moved.md");
    expect(plan.mode).toBe("full");
    expect(plan.fallbackFiles).toEqual(["test/fixtures/moved.ts"]);
  });

  it("preserves non-ASCII fixture paths unquoted with core.quotePath enabled", () => {
    const dir = mkdtempSync(join(tmpdir(), "ado-axi-selective-"));
    tempDirs.push(dir);
    git(dir, "init", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "core.quotePath", "true");
    mkdirSync(join(dir, "test", "fixtures"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "init\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "init");

    writeFileSync(join(dir, "test", "fixtures", "café.json"), "{}\n");
    const untrackedDiff = collectChangedFiles("main", dir);
    expect(untrackedDiff).not.toBeNull();
    const untrackedPlan = classifyChanges(untrackedDiff!.files);
    expect(untrackedPlan.mode).toBe("full");
    expect(untrackedPlan.fallbackFiles).toEqual(["test/fixtures/café.json"]);

    git(dir, "add", ".");
    const trackedDiff = collectChangedFiles("main", dir);
    expect(trackedDiff).not.toBeNull();
    const trackedPlan = classifyChanges(trackedDiff!.files);
    expect(trackedPlan.mode).toBe("full");
    expect(trackedPlan.fallbackFiles).toEqual(["test/fixtures/café.json"]);
  });

  it("still runs the full Vitest suite when typecheck fails on a full-suite fallback", () => {
    const vitestCalls: string[][] = [];
    const exitCode = executeSelective(
      { mergeBase: "abcdef123456", files: ["tsconfig.json"] },
      "origin/main",
      {
        runTypecheck: () => 2,
        runVitest: (args) => {
          vitestCalls.push(args);
          return 0;
        },
        writeStdout: () => {},
      },
    );
    expect(vitestCalls).toEqual([["run"]]);
    expect(exitCode).toBe(2);
  });

  it("still runs the full Vitest suite when typecheck fails on an unresolved diff", () => {
    const vitestCalls: string[][] = [];
    const exitCode = executeSelective(
      null,
      "origin/main",
      {
        runTypecheck: () => 2,
        runVitest: (args) => {
          vitestCalls.push(args);
          return 0;
        },
        writeStdout: () => {},
      },
    );
    expect(vitestCalls).toEqual([["run"]]);
    expect(exitCode).toBe(2);
  });

  it("returns Vitest exit code when typecheck passes and Vitest fails", () => {
    const vitestCalls: string[][] = [];
    const exitCode = executeSelective(
      { mergeBase: "abcdef123456", files: ["src/lib/client.ts"] },
      "origin/main",
      {
        runTypecheck: () => 0,
        runVitest: (args) => {
          vitestCalls.push(args);
          return 1;
        },
        writeStdout: () => {},
      },
    );
    expect(vitestCalls).toEqual([["run"]]);
    expect(exitCode).toBe(1);
  });

  it("skips both typecheck and Vitest for docs-only diffs", () => {
    let typecheckRuns = 0;
    let vitestRuns = 0;
    const exitCode = executeSelective(
      { mergeBase: "abcdef123456", files: ["README.md"] },
      "origin/main",
      {
        runTypecheck: () => {
          typecheckRuns += 1;
          return 0;
        },
        runVitest: () => {
          vitestRuns += 1;
          return 0;
        },
        writeStdout: () => {},
      },
    );
    expect(typecheckRuns).toBe(0);
    expect(vitestRuns).toBe(0);
    expect(exitCode).toBe(0);
  });
});
