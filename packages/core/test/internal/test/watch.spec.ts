import { describe, it, expect } from "@unrift/core";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const WORK = resolve(process.cwd(), "test/watch/.work");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function workspace(name: string, files: Record<string, string>) {
  const dir = join(WORK, name);

  rmSync(dir, { recursive: true, force: true });

  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };

  for (const [path, text] of Object.entries(files)) write(path, text);

  return { dir, write };
}

function watch(dir: string, ...args: string[]) {
  return watchWith({}, dir, ...args);
}

function watchWith(
  env: Record<string, string>,
  dir: string,
  ...args: string[]
) {
  const child = spawn(
    process.execPath,
    [
      resolve(process.cwd(), "bin/unrift.mjs"),
      "--config",
      join(dir, "unrift.config.ts"),
      "--watch",
      ...args,
    ],
    { env: { ...process.env, CI: "", ...env } },
  );
  const out = { text: "" };

  child.stdout.on("data", (chunk) => (out.text += chunk));
  child.stderr.on("data", (chunk) => (out.text += chunk));

  const waitFor = async (check: () => boolean, ms = 5000) => {
    const start = Date.now();

    while (!check() && Date.now() - start < ms) await sleep(50);

    return check();
  };

  return {
    out,
    reruns: () => out.text.split("re-running").length - 1,
    waitFor,
    kill: () => child.kill(),
  };
}

describe("watch mode", () => {
  it("reruns when a file the tests or config import changes", async () => {
    const ws = workspace("imports", {
      "src/value.ts": `export const value = 1;\n`,
      "src/other.ts": `export const other = 1;\n`,
      "src/only-b.ts": `export const b = 1;\n`,
      "settings.ts": `export const bail = false;\n`,
      "unrift.config.ts": `import { bail } from "./settings";\nexport default { testDir: "test", bail };\n`,
      "test/a.spec.ts": `import { it, expect } from "@unrift/core";
import { value } from "../src/value";
it("value", () => expect(value).toBe(1));
`,
      "test/b.spec.ts": `import { it } from "@unrift/core";
import { b } from "../src/only-b";
it("b", () => void b);
`,
    });
    const value = join(ws.dir, "src/value.ts");
    // The workers bundle the tests, they tell the main thread what to watch
    const w = watch(ws.dir, "--workers", "2");

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      // An imported source file, outside the test dir
      writeFileSync(value, `export const value = 2;\n`);
      expect(await w.waitFor(() => w.out.text.includes("1 failed"))).toBe(true);
      expect(w.reruns()).toBe(1);

      // Saved the way many editors do: a new file renamed over the old one.
      // The edit after it still reruns, the new file is watched too.
      await sleep(300);
      writeFileSync(`${value}.tmp`, `export const value = 1;\n`);
      renameSync(`${value}.tmp`, value);
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);
      await sleep(600);
      writeFileSync(value, `export const value = 3;\n`);
      expect(await w.waitFor(() => w.reruns() === 3)).toBe(true);

      // Broken, then put back as it was. That's a cache hit, the failure
      // must still be over: nothing else reruns after it (below).
      await sleep(600);
      writeFileSync(value, `export const value = ;\n`);
      expect(await w.waitFor(() => w.reruns() === 4)).toBe(true);
      await sleep(600);
      writeFileSync(value, `export const value = 3;\n`);
      expect(await w.waitFor(() => w.reruns() === 5)).toBe(true);

      // A deleted test's imports aren't watched anymore, nor is a file
      // nothing imports
      await sleep(600);
      rmSync(join(ws.dir, "test/b.spec.ts"));
      expect(await w.waitFor(() => w.reruns() === 6)).toBe(true);
      await sleep(600);
      ws.write("src/only-b.ts", `export const b = 2;\n`);
      ws.write("src/other.ts", `export const other = 2;\n`);
      await sleep(600);
      expect(w.reruns()).toBe(6);

      // The folder deleted and made again: its files are still watched
      rmSync(join(ws.dir, "src"), { recursive: true });
      ws.write("src/value.ts", `export const value = 1;\n`);
      expect(await w.waitFor(() => w.reruns() === 7)).toBe(true);
      await sleep(600);
      writeFileSync(value, `export const value = 4;\n`);
      expect(await w.waitFor(() => w.reruns() === 8)).toBe(true);

      // A file the config imports
      await sleep(600);
      ws.write("settings.ts", `export const bail = true;\n`);
      expect(await w.waitFor(() => w.reruns() === 9)).toBe(true);
    } finally {
      w.kill();
    }
  }, 25000);

  it("keeps watching through broken files and a moved test dir", async () => {
    // Starts with an import that never built. esbuild puts the error on the
    // test file, not on value.ts.
    const ws = workspace("recover", {
      "src/value.ts": `export const other = 1;\n`,
      "settings.ts": `export const testDir = "test";\n`,
      "unrift.config.ts": `import { testDir } from "./settings";\nexport default { testDir };\n`,
      "test/a.spec.ts": `import { it, expect } from "@unrift/core";
import { value } from "../src/value";
it("value", () => expect(value).toBe(1));
`,
    });
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      // Fixing it reruns
      ws.write("src/value.ts", `export const value = 1;\n`);
      expect(await w.waitFor(() => w.out.text.includes("1 passed"))).toBe(true);
      expect(w.reruns()).toBe(1);

      // A config that doesn't load fails the run, watch mode stays up
      await sleep(600);
      ws.write("settings.ts", `export const testDir = ;\n`);
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);

      // Moved to a test dir that doesn't exist yet
      await sleep(600);
      ws.write("settings.ts", `export const testDir = "moved";\n`);
      expect(await w.waitFor(() => w.reruns() === 3)).toBe(true);

      // Making it with a test in it reruns
      await sleep(600);
      ws.write(
        "moved/b.spec.ts",
        `import { it } from "@unrift/core";\nit("b", () => {});\n`,
      );
      expect(await w.waitFor(() => w.reruns() === 4)).toBe(true);

      // The config deleted, then put back
      const config = join(ws.dir, "unrift.config.ts");
      const text = readFileSync(config, "utf8");

      await sleep(600);
      rmSync(config);
      expect(await w.waitFor(() => w.reruns() === 5)).toBe(true);
      await sleep(600);
      writeFileSync(config, text);
      expect(await w.waitFor(() => w.reruns() === 6)).toBe(true);
    } finally {
      w.kill();
    }
  }, 25000);

  it("reruns for a change saved during a run", async () => {
    const ws = workspace("during", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/slow.spec.ts": `import { it } from "@unrift/core";
it("slow", () => new Promise((r) => setTimeout(r, 1000)));
`,
      "test/gone.spec.ts": `import { it } from "@unrift/core";\nit("gone", () => {});\n`,
      "test/gone2.spec.ts": `import { it } from "@unrift/core";\nit("gone2", () => {});\n`,
      "test/data.txt": "1\n",
      // Moved in later, it keeps this time
      "staging/moved.spec.ts": `import { it } from "@unrift/core";\nit("moved in", () => {});\n`,
    });
    const spec = join(ws.dir, "test/slow.spec.ts");
    const temps = JSON.stringify(
      [1, 2, 3].map((n) => join(ws.dir, `test/temp${n}.json`)),
    );

    // Files a test makes and removes during the run aren't a change, made
    // together and kept a while, so their events come apart and late
    ws.write(
      "test/temp.spec.ts",
      `import { it } from "@unrift/core";\nimport { rmSync, writeFileSync } from "node:fs";\nit("temp", async () => {\n  for (const f of ${temps}) writeFileSync(f, "{}");\n  await new Promise((r) => setTimeout(r, 300));\n  for (const f of ${temps}) rmSync(f);\n});\n`,
    );
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      // The run takes a second, this lands during it
      await sleep(300);
      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);

      // A delete keeps no time to compare, it's a change too
      await w.waitFor(() => w.out.text.split("for changes").length === 3);
      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 3)).toBe(true);
      await sleep(300);
      rmSync(join(ws.dir, "test/gone.spec.ts"));
      expect(await w.waitFor(() => w.reruns() === 4)).toBe(true);
      await sleep(1500);
      expect(w.reruns()).toBe(4);

      // A file that was there, read by a test say, deleted while it waits
      rmSync(join(ws.dir, "test/data.txt"));
      expect(await w.waitFor(() => w.reruns() === 5)).toBe(true);

      // An edit and a delete together, the run they start sees both
      await w.waitFor(() => w.out.text.split("for changes").length === 7);
      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      await sleep(30);
      rmSync(join(ws.dir, "test/gone2.spec.ts"));
      expect(await w.waitFor(() => w.reruns() === 6)).toBe(true);
      await sleep(2500);
      expect(w.reruns()).toBe(6);

      // Moved in during a run, with its old time
      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 7)).toBe(true);
      await sleep(300);
      renameSync(
        join(ws.dir, "staging/moved.spec.ts"),
        join(ws.dir, "test/moved.spec.ts"),
      );
      expect(await w.waitFor(() => w.reruns() === 8)).toBe(true);
      expect(await w.waitFor(() => w.out.text.includes("moved in"))).toBe(true);
    } finally {
      w.kill();
    }
  }, 30000);

  it("runs the edited code of a plain JS import and the matchers module", async () => {
    const ws = workspace("fresh", {
      "unrift.config.ts": `export default { testDir: "test", matchers: ["./setup.mjs"] };\n`,
      "setup.mjs": `import { beforeAll } from "@unrift/core";\nbeforeAll(() => console.log("setup one"));\n`,
      "lib/tag.mjs": `export const tag = "tag one";\n`,
      "lib/x.mjs": `export const x = 1;\n`,
      "lib/y.cjs": `exports.y = 1;\n`,
      // Loaded by Node, with an import and a require() from outside the test dir
      "test/b.spec.mjs": `import { it } from "@unrift/core";\nimport { createRequire } from "node:module";\nimport { x } from "../lib/x.mjs";\nconst { y } = createRequire(import.meta.url)("../lib/y.cjs");\nit("b", () => console.log("x", x, "y", y));\n`,
      "test/helper.js": `import { expect } from "@unrift/core";\nexport function check() {\n  expect(1).toMatchInlineSnapshot();\n}\n`,
      "test/a.spec.js": `import { it } from "@unrift/core";\nimport { check } from "./helper.js";\nit("a", () => check());\n`,
    });
    const helper = join(ws.dir, "test/helper.js");
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      // Node cached the first one, its offsets would land in the new code
      ws.write(
        "test/helper.js",
        `import { expect } from "@unrift/core";\nexport function check() {\n  expect(7).toMatchInlineSnapshot();\n  expect(5).toMatchInlineSnapshot();\n}\n`,
      );
      expect(await w.waitFor(() => w.out.text.includes("2 written"))).toBe(
        true,
      );
      expect(readFileSync(helper, "utf8")).toContain(
        "expect(7).toMatchInlineSnapshot(`7`);\n  expect(5).toMatchInlineSnapshot(`5`);",
      );

      // Outside the test dir, and loaded by Node
      ws.write(
        "setup.mjs",
        `import { beforeAll } from "@unrift/core";\nconst { tag } = await import("./lib/tag.mjs");\nbeforeAll(() => console.log("setup two", tag));\n`,
      );
      expect(await w.waitFor(() => w.out.text.includes("setup two"))).toBe(
        true,
      );

      // What it loads with an awaited import() is watched too
      await sleep(600);
      ws.write("lib/tag.mjs", `export const tag = "tag two";\n`);
      expect(await w.waitFor(() => w.out.text.includes("tag two"))).toBe(true);

      await sleep(600);
      ws.write("lib/x.mjs", `export const x = 2;\n`);
      expect(await w.waitFor(() => w.out.text.includes("x 2 y 1"))).toBe(true);
      await sleep(600);
      ws.write("lib/y.cjs", `exports.y = 2;\n`);
      expect(await w.waitFor(() => w.out.text.includes("x 2 y 2"))).toBe(true);
    } finally {
      w.kill();
    }
  }, 15000);

  it("reruns for a snapshot deleted by hand after unrift removed it once", async () => {
    const snapText = "// Unrift Snapshot v1\n\nexports[`gone 1`] = `1`;\n";
    const ws = workspace("snap-again", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
      // Obsolete, -u removes it
      "test/__snapshots__/a.spec.ts.snap": snapText,
    });
    const snap = join(ws.dir, "test/__snapshots__/a.spec.ts.snap");
    const w = watch(ws.dir, "-u");

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      expect(existsSync(snap)).toBe(false);

      // Put back, then deleted again: both the user's
      ws.write("test/__snapshots__/a.spec.ts.snap", snapText);
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await w.waitFor(() => w.out.text.split("for changes").length === 3);
      await sleep(300);
      rmSync(snap);
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);
    } finally {
      w.kill();
    }
  }, 15000);

  it("reruns for a same-size edit to a snapshot that keeps its mtime", async () => {
    const ws = workspace("snap-same-stamp", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it, expect } from "@unrift/core";\nit("a", () => expect(1).toMatchSnapshot());\n`,
    });
    const snap = join(ws.dir, "test/__snapshots__/a.spec.ts.snap");
    const w = watch(ws.dir);
    // A whole second, a file system that keeps times to the second
    const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      // A run that starts with it at that time
      utimesSync(snap, second, second);
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await w.waitFor(() => w.out.text.split("for changes").length === 3);
      await sleep(300);

      // Same size, same time, other content
      writeFileSync(snap, readFileSync(snap, "utf8").replace("`1`", "`2`"));
      utimesSync(snap, second, second);
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);
    } finally {
      w.kill();
    }
  }, 15000);

  it("reruns for a same-size edit to its inline snapshot in a test dir that's a link", async () => {
    const ws = workspace("linked-inline-same-stamp", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "real-tests/a.spec.ts": `import { it, expect } from "@unrift/core";\nit("a", () => expect(1).toMatchInlineSnapshot());\n`,
    });

    symlinkSync(join(ws.dir, "real-tests"), join(ws.dir, "test"));
    // unrift writes it by its real path, the watcher reports the link
    const spec = join(ws.dir, "test/a.spec.ts");
    const w = watch(ws.dir);
    const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      utimesSync(spec, second, second);
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await w.waitFor(() => w.out.text.split("for changes").length === 3);
      // After the checks that follow a run
      await sleep(2000);

      // Same size, same time, other content
      writeFileSync(spec, readFileSync(spec, "utf8").replace("`1`", "`2`"));
      utimesSync(spec, second, second);
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);
    } finally {
      w.kill();
    }
  }, 15000);

  it("doesn't rerun for a snapshot a worker writes during the run", async () => {
    const ws = workspace("worker-snap", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it, expect } from "@unrift/core";\nit("a", () => expect(1).toMatchSnapshot());\n`,
      // Keeps the run going once a's worker wrote its .snap
      "test/b.spec.ts": `import { it } from "@unrift/core";\nit("b", () => new Promise((r) => setTimeout(r, 1000)));\n`,
    });
    const w = watch(ws.dir, "--workers", "2");

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      ws.write(
        "test/a.spec.ts",
        `import { it, expect } from "@unrift/core";\nit("a", () => { expect(1).toMatchSnapshot(); expect(2).toMatchSnapshot(); });\n`,
      );
      expect(
        await w.waitFor(() => w.out.text.split("written").length === 3),
      ).toBe(true);
      await sleep(1000);
      expect(w.reruns()).toBe(1);

      // An edit to it after the worker wrote it, while the run goes on, is
      // the user's
      const snap = join(ws.dir, "test/__snapshots__/a.spec.ts.snap");

      ws.write(
        "test/a.spec.ts",
        `import { it, expect } from "@unrift/core";\nit("a", () => { expect(1).toMatchSnapshot(); expect(2).toMatchSnapshot(); expect(3).toMatchSnapshot(); });\n`,
      );
      expect(
        await w.waitFor(() => readFileSync(snap, "utf8").includes("a 3")),
      ).toBe(true);
      writeFileSync(snap, readFileSync(snap, "utf8").replace("`3`", "`4`"));
      expect(await w.waitFor(() => w.reruns() === 3)).toBe(true);
    } finally {
      w.kill();
    }
  }, 15000);

  it("doesn't rerun for an event that changed nothing", async () => {
    const ws = workspace("stale", {
      "src/value.ts": `export const value = 1;\n`,
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nimport { value } from "../src/value";\nit("a", () => void value);\n`,
    });
    const value = join(ws.dir, "src/value.ts");
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      // A change event, but not to what the file holds or its mtime
      chmodSync(value, 0o600);
      await sleep(1500);
      expect(w.reruns()).toBe(0);

      writeFileSync(value, `export const value = 2;\n`);
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("doesn't loop on files a test makes and removes at once", async () => {
    const ws = workspace("temp-burst", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
    });
    const temps = JSON.stringify(
      [1, 2, 3].map((n) => join(ws.dir, `test/t${n}.json`)),
    );

    // Each made and removed before any event is read
    ws.write(
      "test/a.spec.ts",
      `import { it } from "@unrift/core";\nimport { rmSync, writeFileSync } from "node:fs";\nit("a", () => {\n  for (const f of ${temps}) {\n    writeFileSync(f, "{}");\n    rmSync(f);\n  }\n});\n`,
    );
    const spec = join(ws.dir, "test/a.spec.ts");
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await sleep(2500);
      expect(w.reruns()).toBe(1);
    } finally {
      w.kill();
    }
  });

  it("reruns for a folder moved in with its tests further down", async () => {
    const ws = workspace("moved-folder", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
      "staging/feat/unit/n.spec.ts": `import { it } from "@unrift/core";\nit("nested", () => {});\n`,
    });
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      renameSync(join(ws.dir, "staging/feat"), join(ws.dir, "test/feat"));
      expect(await w.waitFor(() => w.out.text.includes("nested"))).toBe(true);

      // Out and back in, its tests were known gone
      await w.waitFor(() => w.out.text.split("for changes").length === 3);
      renameSync(join(ws.dir, "test/feat"), join(ws.dir, "staging/feat"));
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);
      await w.waitFor(() => w.out.text.split("for changes").length === 4);
      // Once the checks after the run are done, only its event says so
      await sleep(1500);
      renameSync(join(ws.dir, "staging/feat"), join(ws.dir, "test/feat"));
      expect(await w.waitFor(() => w.reruns() === 3)).toBe(true);
      expect(
        await w.waitFor(() => w.out.text.split("nested").length - 1 === 2),
      ).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("reruns for a snapshot edited while its folder was moved out and back", async () => {
    const ws = workspace("snap-moved-back", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/sub/a.spec.ts": `import { it, expect } from "@unrift/core";\nit("a", () => expect(1).toMatchSnapshot());\n`,
    });
    const w = watch(ws.dir);

    try {
      // The first run writes it, unrift's own write in its folder
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      await sleep(1500);
      renameSync(join(ws.dir, "test/sub"), join(ws.dir, "away"));
      writeFileSync(
        join(ws.dir, "away/__snapshots__/a.spec.ts.snap"),
        "exports[`a 1`] = `2`;\n",
      );
      renameSync(join(ws.dir, "away"), join(ws.dir, "test/sub"));
      expect(await w.waitFor(() => w.out.text.includes("1 failed"))).toBe(true);
    } finally {
      w.kill();
    }
  }, 15000);

  it("doesn't loop on a dot folder a test makes again each run", async () => {
    const ws = workspace("dot-folder", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nimport { mkdirSync, rmSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nit("a", () => {\n  const gen = join(process.env.TEST_DIR!, ".gen");\n  rmSync(gen, { recursive: true, force: true });\n  mkdirSync(gen);\n  writeFileSync(join(gen, "mod.js"), "export {};\\n");\n});\n`,
    });
    const w = watchWith({ TEST_DIR: join(ws.dir, "test") }, ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      await sleep(1500);
      ws.write(
        "test/a.spec.ts",
        readFileSync(join(ws.dir, "test/a.spec.ts"), "utf8"),
      );
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await sleep(2500);
      expect(w.reruns()).toBe(1);
    } finally {
      w.kill();
    }
  }, 15000);

  it("reruns for a folder moved back with a file in it changed", async () => {
    const ws = workspace("moved-back", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/sub/deep/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
      "test/sub/deep/b.spec.ts": `import { it } from "@unrift/core";\nit("b", () => {});\n`,
    });
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      // Once the checks after the run are done, only its events say so
      await sleep(1500);
      // a.spec.ts as it was, so the folder looks known
      renameSync(join(ws.dir, "test/sub"), join(ws.dir, "away"));
      ws.write(
        "away/deep/b.spec.ts",
        `import { it } from "@unrift/core";\nit("b changed", () => {});\n`,
      );
      renameSync(join(ws.dir, "away"), join(ws.dir, "test/sub"));
      expect(await w.waitFor(() => w.out.text.includes("b changed"))).toBe(
        true,
      );
    } finally {
      w.kill();
    }
  }, 15000);

  it("reruns for a fixture saved during the first run, and after", async () => {
    const ws = workspace("fixture-first", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/data.txt": "1\n",
      "test/a.spec.ts": `import { it } from "@unrift/core";\nimport { writeFileSync } from "node:fs";\nit("a", async () => {\n  writeFileSync(process.env.STARTED!, "");\n  await new Promise((r) => setTimeout(r, 1000));\n});\n`,
    });
    const started = join(ws.dir, "started");
    const data = join(ws.dir, "test/data.txt");
    const w = watchWith({ STARTED: started }, ws.dir);

    try {
      expect(await w.waitFor(() => existsSync(started))).toBe(true);
      writeFileSync(data, "2\n");
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await w.waitFor(() => w.out.text.split("for changes").length === 3);
      writeFileSync(data, "33\n");
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("doesn't rerun for a test's temp file or a dot folder while a build fails", async () => {
    const ws = workspace("fallback-temp", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/broken.spec.ts": `import { it } from "@unrift/core";\nit("broken", () => {\n`,
    });
    const tmp = JSON.stringify(join(ws.dir, "test/tmp.json"));

    ws.write(
      "test/temp.spec.ts",
      `import { it } from "@unrift/core";\nimport { rmSync, writeFileSync } from "node:fs";\nit("temp", async () => {\n  writeFileSync(${tmp}, "{}");\n  await new Promise((r) => setTimeout(r, 300));\n  rmSync(${tmp});\n});\n`,
    );
    const broken = join(ws.dir, "test/broken.spec.ts");
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      writeFileSync(broken, readFileSync(broken, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await sleep(2500);
      expect(w.reruns()).toBe(1);

      // Nor for a dot folder's file next to the config, a tool's cache say
      ws.write(".cache/x.js", "export {};\n");
      await sleep(2500);
      expect(w.reruns()).toBe(1);
    } finally {
      w.kill();
    }
  }, 15000);

  it("reruns for a fixtures folder moved out", async () => {
    const ws = workspace("fixtures-folder", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/fixtures/data.txt": "1\n",
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
    });
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      // Linux reports only the folder, not what's in it (macOS reports
      // the file too)
      renameSync(join(ws.dir, "test/fixtures"), join(ws.dir, "fixtures"));
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("keeps one recheck going, a run that starts another doesn't add one", async () => {
    // A test that rewrites a file the dir had reruns each time, like it does
    // without a recheck. They mustn't pile up.
    const ws = workspace("recheck-pile", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/out.json": "{}",
      "test/a.spec.ts": `import { it } from "@unrift/core";\nimport { writeFileSync } from "node:fs";\nit("a", () => writeFileSync(${JSON.stringify("OUT")}, String(Math.random())));\n`,
    });

    ws.write(
      "test/a.spec.ts",
      `import { it } from "@unrift/core";\nimport { writeFileSync } from "node:fs";\nit("a", () => writeFileSync(${JSON.stringify(join(ws.dir, "test/out.json"))}, String(Math.random())));\n`,
    );
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      await sleep(3000);
      // A run takes a few tens of ms, piled up they'd be in the thousands
      expect(w.reruns()).toBeLessThan(60);
    } finally {
      w.kill();
    }
  }, 15000);

  it("doesn't rerun for a temp file a test imports and removes", async () => {
    const ws = workspace("temp-import", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
    });
    const dir = JSON.stringify(join(ws.dir, "test"));

    // A new name each run, so Node imports it again
    ws.write(
      "test/a.spec.ts",
      `import { it, expect } from "@unrift/core";\nimport { rmSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { pathToFileURL } from "node:url";\nit("a", async () => {\n  const file = join(${dir}, \`gen-\${Date.now()}-\${Math.random()}.mjs\`);\n  writeFileSync(file, "export const v = 1;\\n");\n  const { v } = await import(pathToFileURL(file).href);\n  rmSync(file);\n  expect(v).toBe(1);\n});\n`,
    );
    const spec = join(ws.dir, "test/a.spec.ts");
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      await sleep(2000);
      expect(w.reruns()).toBe(0);

      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await sleep(2000);
      expect(w.reruns()).toBe(1);
    } finally {
      w.kill();
    }
  }, 15000);

  it("doesn't rerun for a temp folder a test imports from and removes", async () => {
    const ws = workspace("temp-folder", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
    });
    const tmp = JSON.stringify(join(ws.dir, "test/tmp"));

    ws.write(
      "test/a.spec.ts",
      `import { it, expect } from "@unrift/core";\nimport { mkdirSync, rmSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { pathToFileURL } from "node:url";\nit("a", async () => {\n  mkdirSync(${tmp}, { recursive: true });\n  const file = join(${tmp}, \`gen-\${Date.now()}-\${Math.random()}.mjs\`);\n  writeFileSync(file, "export const v = 1;\\n");\n  const { v } = await import(pathToFileURL(file).href);\n  rmSync(${tmp}, { recursive: true });\n  expect(v).toBe(1);\n});\n`,
    );
    const spec = join(ws.dir, "test/a.spec.ts");
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await sleep(2500);
      expect(w.reruns()).toBe(1);
    } finally {
      w.kill();
    }
  });

  it("reruns for a folder moved in with a link to nothing in it", async () => {
    const ws = workspace("dangling", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
      "staging/feat/n.spec.ts": `import { it } from "@unrift/core";\nit("linked", () => {});\n`,
    });

    symlinkSync(join(ws.dir, "nowhere"), join(ws.dir, "staging/feat/link"));
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      renameSync(join(ws.dir, "staging/feat"), join(ws.dir, "test/feat"));
      expect(await w.waitFor(() => w.out.text.includes("linked"))).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("reruns for a dot file in the test dir", async () => {
    const ws = workspace("dotfile", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/.env.test": "A=1\n",
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
    });
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      writeFileSync(join(ws.dir, "test/.env.test"), "A=22\n");
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("reruns for a fix saved during the first run of a build that fails", async () => {
    const ws = workspace("fix-first", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      // Its import isn't there yet
      "test/a.spec.ts": `import { it } from "@unrift/core";\nimport { v } from "../src/helper";\nit("a", () => void v);\n`,
      // Keeps the first run going
      "test/b.spec.ts": `import { it } from "@unrift/core";\nimport { writeFileSync } from "node:fs";\nit("b", async () => {\n  writeFileSync(process.env.STARTED!, "");\n  await new Promise((r) => setTimeout(r, 1000));\n});\n`,
    });
    // Outside the config's folder: while the build fails, a file there is a
    // change too
    const started = join(tmpdir(), `unrift-fix-first-${process.pid}`);

    rmSync(started, { force: true });
    const w = watchWith({ STARTED: started }, ws.dir);

    try {
      expect(await w.waitFor(() => existsSync(started))).toBe(true);
      ws.write("src/helper.ts", `export const v = 1;\n`);
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("doesn't rerun for what an editor or the OS writes", async () => {
    const ws = workspace("editor-files", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
      "test/.a.spec.ts.swp": "1",
      "test/.DS_Store": "1",
    });
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      // Vim writes its swap file while you type, and removes it once done
      writeFileSync(join(ws.dir, "test/.a.spec.ts.swp"), "22");
      writeFileSync(join(ws.dir, "test/.DS_Store"), "22");
      await sleep(1500);
      rmSync(join(ws.dir, "test/.a.spec.ts.swp"));
      await sleep(1500);
      expect(w.reruns()).toBe(0);
    } finally {
      w.kill();
    }
  }, 15000);

  it("reruns for a test file deleted during the first run", async () => {
    const ws = workspace("deleted-first", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/b.spec.ts": `import { it } from "@unrift/core";\nit("b", () => {});\n`,
      "test/z.spec.ts": `import { it } from "@unrift/core";\nimport { writeFileSync } from "node:fs";\nit("z", async () => {\n  writeFileSync(process.env.STARTED!, "");\n  await new Promise((r) => setTimeout(r, 1000));\n});\n`,
    });
    const started = join(ws.dir, "started");
    const w = watchWith({ STARTED: started }, ws.dir);

    try {
      expect(await w.waitFor(() => existsSync(started))).toBe(true);
      rmSync(join(ws.dir, "test/b.spec.ts"));
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("doesn't rerun at start for a test dir that's a link", async () => {
    const ws = workspace("linked", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "real-tests/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
      // Its snapshot is written while a build fails: the config's folder is
      // watched too, it reports the write by the real path
      "real-tests/b.spec.ts": `import { it, expect } from "@unrift/core";\nit("b", () => expect(1).toMatchSnapshot());\n`,
      "real-tests/broken.spec.ts": `import { it } from "@unrift/core";\nit("broken", () => {\n`,
    });

    symlinkSync(join(ws.dir, "real-tests"), join(ws.dir, "test"));
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      await sleep(1500);
      expect(w.reruns()).toBe(0);
    } finally {
      w.kill();
    }
  }, 15000);

  it("doesn't rerun for its own inline snapshot in a test dir that's a link", async () => {
    const ws = workspace("linked-inline", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "real-tests/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
    });

    symlinkSync(join(ws.dir, "real-tests"), join(ws.dir, "test"));
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      // unrift notes the write by its real path, the watcher reports the link
      writeFileSync(
        join(ws.dir, "real-tests/a.spec.ts"),
        `import { it, expect } from "@unrift/core";\nit("a", () => expect({ a: 1 }).toMatchInlineSnapshot());\n`,
      );
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await sleep(2000);
      expect(w.reruns()).toBe(1);

      // Your own edit after it, through the link, is a change
      const spec = join(ws.dir, "test/a.spec.ts");

      writeFileSync(spec, readFileSync(spec, "utf8") + "\n");
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("doesn't loop on a link to a folder in the test dir", async () => {
    const ws = workspace("folder-link", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      // A file made and removed in the folder changes the folder's time
      "test/sub/b.spec.ts": `import { it, expect } from "@unrift/core";\nimport { rmSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nit("b", () => {\n  const tmp = join(process.env.SUB!, "tmp.json");\n  writeFileSync(tmp, "{}");\n  rmSync(tmp);\n  expect(1).toMatchSnapshot();\n});\n`,
    });

    const env = { SUB: join(ws.dir, "test/sub") };

    symlinkSync(join(ws.dir, "test/sub"), join(ws.dir, "test/alias"));
    // Its snapshot written already, the link leads to it
    const first = watchWith(env, ws.dir);

    expect(
      await first.waitFor(() => first.out.text.includes("for changes")),
    ).toBe(true);
    first.kill();

    const w = watchWith(env, ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      await sleep(2000);
      expect(w.reruns()).toBe(0);

      // Saved, it reruns once
      ws.write(
        "test/sub/b.spec.ts",
        readFileSync(join(ws.dir, "test/sub/b.spec.ts"), "utf8"),
      );
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await sleep(2000);
      expect(w.reruns()).toBe(1);
    } finally {
      w.kill();
    }
  }, 15000);

  it("reruns for a missing import made, and a fixture put back", async () => {
    const ws = workspace("put-back", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      // Node loads it, not bundled: the run never says it uses helper.mjs
      "test/a.spec.mjs": `import { it } from "@unrift/core";\nimport { readFileSync } from "node:fs";\nimport { value } from "./helper.mjs";\nit("a", () => void readFileSync(new URL("./data.json", import.meta.url)) + value);\n`,
      "test/data.json": "{}\n",
      "test/b.spec.ts": `import { it } from "@unrift/core";\nit("b", () => {});\n`,
    });
    const settle = async (runs: number) => {
      await w.waitFor(
        () => w.out.text.split("for changes").length === runs + 2,
      );
      await sleep(1500);
    };
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      await sleep(1500);
      ws.write("test/helper.mjs", `export const value = 1;\n`);
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);

      // Gone, another run, then back
      await settle(1);
      rmSync(join(ws.dir, "test/data.json"));
      expect(await w.waitFor(() => w.reruns() === 2)).toBe(true);
      await settle(2);
      ws.write(
        "test/b.spec.ts",
        readFileSync(join(ws.dir, "test/b.spec.ts"), "utf8"),
      );
      expect(await w.waitFor(() => w.reruns() === 3)).toBe(true);
      await settle(3);
      ws.write("test/data.json", "{}\n");
      expect(await w.waitFor(() => w.reruns() === 4)).toBe(true);
    } finally {
      w.kill();
    }
  }, 30000);

  it("reruns for a new link to a folder of tests, and when it's gone", async () => {
    const ws = workspace("new-link", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
      "shared/s.spec.ts": `import { it } from "@unrift/core";\nit("linked in", () => {});\n`,
    });
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      // Once the checks after the run are done, only its event says so
      await sleep(1500);
      symlinkSync(join(ws.dir, "shared"), join(ws.dir, "test/alias"));
      expect(await w.waitFor(() => w.out.text.includes("linked in"))).toBe(
        true,
      );
      expect(w.reruns()).toBe(1);

      // A test file added in it, by the link's path
      await w.waitFor(() => w.out.text.split("for changes").length === 3);
      await sleep(1500);
      ws.write(
        "shared/t.spec.ts",
        `import { it } from "@unrift/core";\nit("added in it", () => {});\n`,
      );
      expect(await w.waitFor(() => w.out.text.includes("added in it"))).toBe(
        true,
      );

      await w.waitFor(() => w.out.text.split("for changes").length === 4);
      await sleep(1500);
      rmSync(join(ws.dir, "test/alias"));
      expect(await w.waitFor(() => w.reruns() === 3)).toBe(true);
    } finally {
      w.kill();
    }
  }, 20000);

  it("doesn't rerun for the tests already in a test dir it moved to", async () => {
    const ws = workspace("moved-full", {
      "settings.ts": `export const testDir = "test";\n`,
      "unrift.config.ts": `import { testDir } from "./settings";\nexport default { testDir };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
      "other/b.spec.ts": `import { it } from "@unrift/core";\nit("b", () => {});\n`,
    });
    const w = watch(ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );
      ws.write("settings.ts", `export const testDir = "other";\n`);
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
      await sleep(2000);
      expect(w.reruns()).toBe(1);
    } finally {
      w.kill();
    }
  });

  it("reruns for a test file moved in during the first run", async () => {
    const ws = workspace("moved-first", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nimport { writeFileSync } from "node:fs";\nit("a", async () => {\n  writeFileSync(process.env.STARTED!, "");\n  await new Promise((r) => setTimeout(r, 1000));\n});\n`,
      "staging/m.spec.ts": `import { it } from "@unrift/core";\nit("moved in first", () => {});\n`,
    });
    const started = join(ws.dir, "started");

    // A move keeps the file's old time
    utimesSync(join(ws.dir, "staging/m.spec.ts"), 1000, 1000);
    const w = watchWith({ STARTED: started }, ws.dir);

    try {
      expect(await w.waitFor(() => existsSync(started))).toBe(true);
      renameSync(
        join(ws.dir, "staging/m.spec.ts"),
        join(ws.dir, "test/m.spec.ts"),
      );
      expect(await w.waitFor(() => w.out.text.includes("moved in first"))).toBe(
        true,
      );
    } finally {
      w.kill();
    }
  });

  it("reruns for a save made before the watchers were up", async () => {
    const ws = workspace("before-watch", {
      "src/value.ts": `export const value = 1;\n`,
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      // The first run waits, it's before the watchers are set up
      "test/a.spec.ts": `import { it } from "@unrift/core";\nimport { writeFileSync } from "node:fs";\nimport { value } from "../src/value";\nit("a", async () => {\n  writeFileSync(process.env.STARTED!, "");\n  await new Promise((r) => setTimeout(r, 1000));\n  void value;\n});\n`,
    });
    const started = join(ws.dir, "started");
    const w = watchWith({ STARTED: started }, ws.dir);

    try {
      expect(await w.waitFor(() => existsSync(started))).toBe(true);
      ws.write("src/value.ts", `export const value = 2;\n`);
      expect(await w.waitFor(() => w.reruns() === 1)).toBe(true);
    } finally {
      w.kill();
    }
  });

  it("says it's watching once the watchers are set up", async () => {
    const ws = workspace("ready", {
      "unrift.config.ts": `export default { testDir: "test" };\n`,
      "test/a.spec.ts": `import { it } from "@unrift/core";\nit("a", () => {});\n`,
    });
    const w = watchWith({ UNRIFT_DEBUG: "1" }, ws.dir);

    try {
      expect(await w.waitFor(() => w.out.text.includes("for changes"))).toBe(
        true,
      );

      const text = w.out.text;

      expect(
        text.indexOf(`[unrift] watching ${join(ws.dir, "test")}`),
      ).toBeLessThan(text.indexOf("for changes"));
    } finally {
      w.kill();
    }
  });

  it("reloads an edited config Node runs without bundling", () => {
    // Watch mode loads the config again on every run
    const ws = workspace("native-config", {
      "unrift.config.mjs": `export default { testDir: "a" };\n`,
      "unrift.config.cjs": `module.exports = { testDir: "a" };\n`,
    });
    const script = join(ws.dir, "load.mjs");

    writeFileSync(
      script,
      `import { loadConfigFromPath } from ${JSON.stringify(pathToFileURL(resolve(process.cwd(), "dist/esm/utils/loadConfig.js")).href)};
import { readFileSync, writeFileSync } from "node:fs";
const out = [];
for (const name of ["unrift.config.mjs", "unrift.config.cjs"]) {
  const path = ${JSON.stringify(ws.dir)} + "/" + name;
  out.push((await loadConfigFromPath(path)).config.testDir);
  writeFileSync(path, readFileSync(path, "utf8").replace('"a"', '"b"'));
  out.push((await loadConfigFromPath(path)).config.testDir);
}
console.log(JSON.stringify(out));
`,
    );

    const res = spawnSync(process.execPath, [script], { encoding: "utf8" });

    expect(JSON.parse(res.stdout)).toEqual(["a", "b", "a", "b"]);
  });
});
