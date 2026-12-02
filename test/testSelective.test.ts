import { describe, expect, it } from "vitest";
import {
  classifyChanges,
  FULL_SUITE_EXACT_FILES,
  FULL_SUITE_PREFIXES,
  isDocsOnlyFile,
  isFullSuiteFallback,
  normalizeRepoPath,
} from "../scripts/test-selective.ts";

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
  });

  it("uses selective mode for leaf scripts with dedicated tests", () => {
    expect(classifyChanges(["scripts/release-notes.ts"]).mode).toBe("selective");
    expect(classifyChanges(["scripts/benchmark/scrub.ts"]).mode).toBe("selective");
    expect(classifyChanges(["test/testResults.test.ts"]).mode).toBe("selective");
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
    "test/fixtures/no-network.ts",
    "test/fixtures/repo-admin-config.json",
    "tsconfig.extra.json",
    "vitest.config.ts",
    "vite.config.mts",
  ])("falls back to full suite for shared/config path %s", (file) => {
    expect(isFullSuiteFallback(file)).toBe(true);
    const plan = classifyChanges([file]);
    expect(plan.mode).toBe("full");
    expect(plan.fallbackFiles).toEqual([file]);
  });

  it("exports the expected shared directory prefixes", () => {
    expect(FULL_SUITE_PREFIXES).toEqual(["src/bin/", "src/lib/", "test/fixtures/"]);
  });

  it("prefers full-suite fallback over docs-only when both are present", () => {
    const plan = classifyChanges(["README.md", "pnpm-lock.yaml"]);
    expect(plan.mode).toBe("full");
    expect(plan.fallbackFiles).toEqual(["pnpm-lock.yaml"]);
  });
});
