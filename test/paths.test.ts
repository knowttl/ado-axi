import { describe, expect, it } from "vitest";
import { collapseHomeDirectory } from "../src/lib/paths.js";

describe("collapseHomeDirectory", () => {
  it.each([
    ["/home/ab/.config/ado-axi/config.json", "/home/ab", "~/.config/ado-axi/config.json"],
    ["/home/ab/x", "/home/ab/", "~/x"],
    ["C:\\Users\\ab\\x", "C:\\Users\\ab", "~\\x"],
    ["/tmp/x", "/", "~/tmp/x"],
    ["/home/abc/x", "/home/ab", "/home/abc/x"],
    ["/srv/home/ab/x", "/home/ab", "/srv/home/ab/x"],
    ["/tmp/x", "", "/tmp/x"],
  ])("shows %s with home %j as %s", (path, home, expected) => {
    expect(collapseHomeDirectory(path, home)).toBe(expected);
  });
});
