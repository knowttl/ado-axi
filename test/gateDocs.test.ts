import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const ROOT_FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md"];
const DOC_DIRS = ["doc", "docs"];
const CLAUSE_SPLIT = /[.!?;,()]+|\s+(?:and|but|so)\s+/i;
const GATE_PHRASES = [
  "git push no-mistakes",
  "push to no-mistakes",
  "push to the no-mistakes",
  "no-mistakes gate",
  "no-mistakes remote",
  "no-mistakes check",
  "via no-mistakes",
  "through no-mistakes",
  "use no-mistakes",
];
const CURRENT_GATE_PATTERN =
  /\bno-mistakes\s+(?:is(?!\s+no\s+longer)|as|runs|enforces|gates|validates|checks|merges)\b/i;
const HISTORICAL_AFTER_GATE =
  /\bno-mistakes(?:\s+(?:gate|remote|check))?\s+(?:was|were|had\s+been|has\s+been|is\s+no\s+longer|ran|checked|gated|enforced|validated|merged|used\s+to)\b/i;
const HISTORICAL_BEFORE_GATE =
  /\b(?:retired|removed|replaced|deprecated|dropped|sunset|former|formerly|old|legacy|previous|previously|used\s+to(?:\s+\w+){0,3}|used|pushed|ran|went)\s+(?:the\s+|to\s+|to\s+the\s+|through\s+|through\s+the\s+|via\s+|via\s+the\s+|`?git\s+push\s+)?no-mistakes\b/i;

function clauseDescribesCurrentGate(clause: string): boolean {
  const text = clause.toLowerCase();
  if (HISTORICAL_AFTER_GATE.test(text) || HISTORICAL_BEFORE_GATE.test(text)) return false;
  return (
    GATE_PHRASES.some((phrase) => text.includes(phrase)) ||
    CURRENT_GATE_PATTERN.test(text)
  );
}

function describesCurrentGate(line: string): boolean {
  return line.split(CLAUSE_SPLIT).some(clauseDescribesCurrentGate);
}

function markdownUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === join(ROOT, "docs", "design") ? [] : markdownUnder(path);
    return /\.mdx?$/i.test(entry.name) && !/^CHANGELOG/i.test(entry.name) ? [path] : [];
  });
}

describe("merge gate description", () => {
  it("never names the retired gate in root instruction files, doc or docs", () => {
    const paths = [
      ...ROOT_FILES.map((file) => join(ROOT, file)).filter(existsSync),
      ...DOC_DIRS.map((dir) => join(ROOT, dir)).filter(existsSync).flatMap(markdownUnder),
    ];
    const offenders = paths.flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .flatMap((text, index) => (describesCurrentGate(text) ? [`${relative(ROOT, path)}:${index + 1}`] : [])),
    );
    if (existsSync(join(ROOT, ".no-mistakes.yaml"))) offenders.push(".no-mistakes.yaml");
    expect(offenders).toEqual([]);
  });

  it("allows past-tense historical accounts of when the gate ran", () => {
    expect(describesCurrentGate("Until December 2026, no-mistakes ran as the merge gate.")).toBe(false);
    expect(describesCurrentGate("Before December 2026, the no-mistakes gate ran on every push.")).toBe(false);
    expect(describesCurrentGate("The no-mistakes gate was retired in favour of the local check.")).toBe(false);
    expect(describesCurrentGate("Previously, contributors used `git push no-mistakes` before merge.")).toBe(false);
    expect(describesCurrentGate("We used to push to no-mistakes to merge.")).toBe(false);
    expect(describesCurrentGate("Merging requires `git push no-mistakes` to pass first.")).toBe(true);
    expect(describesCurrentGate("no-mistakes is the current gate for this repo.")).toBe(true);
    expect(describesCurrentGate("Before merging, push to the no-mistakes remote.")).toBe(true);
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
});

describe("full check script", () => {
  it("installs with the frozen lockfile before typecheck, build and tests", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.scripts["test:selective"]).toBe(
      "pnpm install --frozen-lockfile --ignore-scripts && pnpm run typecheck && pnpm run build && pnpm test",
    );
  });
});
