import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

it("typechecks Vitest TypeScript files across extensions and locations", () => {
  const root = mkdtempSync(join(tmpdir(), "ado-typecheck-"));
  try {
    for (const config of ["tsconfig.json", "tsconfig.tooling.json"]) {
      copyFileSync(join(import.meta.dirname, "..", config), join(root, config));
    }
    const files = ["test/nested/a.test.tsx", "test/b.spec.cts", "c.test.mts", "src/d.spec.ts"];
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "");
    }
    const { config } = ts.readConfigFile(join(root, "tsconfig.tooling.json"), ts.sys.readFile);
    const { fileNames, options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
    expect(fileNames.sort()).toEqual(files.map((file) => join(root, file)).sort());
    expect(options.jsx).toBeDefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
