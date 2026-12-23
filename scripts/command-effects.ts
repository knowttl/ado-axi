import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commandEffectsDocument } from "../src/lib/commandEffects.js";

const path = join(import.meta.dirname, "..", "command-effects.json");
const expected = `${JSON.stringify(commandEffectsDocument(), null, 2)}\n`;
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== expected) {
    console.error("command-effects.json is stale; run pnpm run effects");
    process.exit(1);
  }
} else writeFileSync(path, expected);
