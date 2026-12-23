import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMAND_HELP, TOP_LEVEL_HELP } from "../src/help.js";
import {
  COMMAND_LEAVES,
  LOCAL_COMMANDS,
  LOCAL_FILE_WRITES,
  commandEffect,
  commandEffectsDocument,
} from "../src/lib/commandEffects.js";
import { isWriteCommand } from "../src/lib/writes.js";

const ROOT = join(import.meta.dirname, "..");

const HELP_LINES = [...TOP_LEVEL_HELP, ...Object.values(COMMAND_HELP).flatMap((text) => text.split("\n"))];

function unlabelled(lines: string[]): string[] {
  const leaves = new Set<string>(COMMAND_LEAVES);
  return helpPaths(lines).filter(
    (path) => !leaves.has(path) && ![...leaves].some((leaf) => leaf.startsWith(`${path} `)),
  );
}

function helpPaths(lines: string[]): string[] {
  return lines.flatMap((line) => {
    const words = line.trim().split(/\s+/);
    if (words[0] !== "ado-axi") return [];
    const path: string[][] = [];
    for (const word of words.slice(1)) {
      if (!/^[a-z][a-z-]*(\|[a-z][a-z-]*)*$/.test(word)) break;
      path.push(word.split("|"));
    }
    return path.reduce<string[]>(
      (prefixes, options) => prefixes.flatMap((prefix) => options.map((option) => `${prefix} ${option}`.trim())),
      [""],
    ).filter(Boolean);
  });
}

describe("command effects", () => {
  it("matches the generated command-effects.json", () => {
    expect(readFileSync(join(ROOT, "command-effects.json"), "utf8")).toBe(
      `${JSON.stringify(commandEffectsDocument(), null, 2)}\n`,
    );
  });

  it("labels a command write exactly when the write gate treats it as a write", () => {
    for (const leaf of COMMAND_LEAVES) {
      if (leaf in LOCAL_COMMANDS || leaf in LOCAL_FILE_WRITES || leaf === "api") continue;
      const [command, ...rest] = leaf.split(" ");
      expect(commandEffect(leaf).effect, leaf).toBe(isWriteCommand(command!, rest) ? "write" : "read");
    }
  });

  it("labels config init and config add local while the write setting still gates them", () => {
    for (const leaf of ["config init", "config add"]) {
      expect(commandEffect(leaf).effect).toBe("local");
      expect(isWriteCommand("config", [leaf.split(" ")[1]!])).toBe(true);
    }
    expect(commandEffect("config list").effect).toBe("local");
    expect(commandEffect("api").effect).toBe("dynamic");
    expect(commandEffect("pipeline runs artifact download").effect).toBe("write");
  });

  it("covers every command path the help names", () => {
    expect(unlabelled(HELP_LINES)).toEqual([]);
  });

  it("reports a help path with no label", () => {
    expect(unlabelled(["ado-axi pipeline release list|purge <id>"])).toEqual(["pipeline release purge"]);
  });
});
