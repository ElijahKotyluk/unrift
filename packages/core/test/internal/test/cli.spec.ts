import { it, expect } from "@unrift/core";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

// cwd during `test:internal` is packages/core
const cli = (...args: string[]) =>
  spawnSync(
    process.execPath,
    [resolve(process.cwd(), "bin/unrift.mjs"), ...args],
    { encoding: "utf8" },
  );
const config = resolve(process.cwd(), "test/wrapper/unrift.config.ts");

it("reads a flag's value after an equals sign", () => {
  const proc = cli(`--config=${config}`, "--workers=2", "--grep=wrapper", "-j");

  expect(proc.status).toBe(0);
  expect(JSON.parse(proc.stdout).passed).toBe(1);
});

it("fails on a flag it doesn't know instead of reading it as the pattern", () => {
  const proc = cli("--config", config, "--wokers", "2");

  expect(proc.status).toBe(1);
  expect(proc.stdout).toBe("");
  expect(proc.stderr).toContain("Unknown option '--wokers'");
});
