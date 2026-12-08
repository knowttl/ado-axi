import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const FILES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "README.md"];
const DIRS = ["docs", "doc"];
const GATE_PHRASES = [
  "no-mistakes gate",
  "no-mistakes pipeline",
  "no-mistakes validates",
  "validated by no-mistakes",
  "validated through no-mistakes",
  "run no-mistakes",
  "git push no-mistakes",
  "push to no-mistakes",
  "through no-mistakes",
  "via no-mistakes",
];

const GATE_PATTERNS = [/no-mistakes\s+(is|as)\s+(the\s+)?(current\s+|merge\s+|local\s+)?(gate|check)/];
const RETIRED_WORDS = /\b(retired|removed|formerly|previously|replaced|no longer|was|were)\b/;

function describesGate(line: string): boolean {
  const text = line.toLowerCase();
  if (RETIRED_WORDS.test(text)) return false;
  return GATE_PHRASES.some((phrase) => text.includes(phrase)) || GATE_PATTERNS.some((pattern) => pattern.test(text));
}

function markdownUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownUnder(path);
    return /\.mdx?$/i.test(name) && !/^CHANGELOG/i.test(name) ? [path] : [];
  });
}

describe("merge gate description", () => {
  it("has no no-mistakes config and no instruction file or doc naming it as the current gate", () => {
    const paths = [
      ...FILES.map((file) => join(ROOT, file)).filter(existsSync),
      ...DIRS.flatMap((dir) => markdownUnder(join(ROOT, dir))),
    ];
    const offenders = paths.flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .map((line, index) => ({ path, line: index + 1, text: line.toLowerCase() }))
        .filter(({ text }) => describesGate(text))
        .map(({ path: file, line }) => `${file.slice(ROOT.length + 1)}:${line}`),
    );
    if (existsSync(join(ROOT, ".no-mistakes.yaml"))) offenders.push(".no-mistakes.yaml");
    expect(offenders).toEqual([]);
  });
});

describe("gate phrase matching", () => {
  it("flags a line that states no-mistakes is the current gate", () => {
    expect(describesGate("no-mistakes is the current gate for this repo.")).toBe(true);
  });

  it("ignores a line that says the gate was retired", () => {
    expect(describesGate("The no-mistakes gate was retired in favour of the local check.")).toBe(false);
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
