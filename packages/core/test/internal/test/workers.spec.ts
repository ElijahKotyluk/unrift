import { describe, it, expect } from "@unrift/core";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  commitInlineEdits,
  resetInlineSnapshots,
  takeInlineEdits,
  writeInlineSnapshots,
} from "../../../src/snapshot/inline.js";

type Result = { description: string; status: string };

function spawnRun(args: string[], env: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    [
      resolve(process.cwd(), "bin/unrift.mjs"),
      "--config",
      resolve(process.cwd(), "test/workers/unrift.config.ts"),
      ...args,
    ],
    // A worker that exits without the run noticing would hang it
    { encoding: "utf8", timeout: 20_000, env: { ...process.env, ...env } },
  );
}

function run(args: string[], env?: Record<string, string>) {
  const res = spawnRun(["--json", ...args], env);

  let results: Result[] = [];

  try {
    results = JSON.parse(res.stdout).results;
  } catch {
    // A run that failed before reporting
  }

  return {
    stderr: res.stderr,
    statuses: results.map(
      (r) => `${r.description.split(" › ").pop()}: ${r.status}`,
    ),
  };
}

describe("workers", () => {
  it("runs files in worker threads and reports them in file order", () => {
    expect(run(["--workers", "2", "order"]).statuses).toEqual([
      "a runs in a worker: pass",
      "b: pass",
      "c: pass",
    ]);
  });

  it("stops the other workers on bail", () => {
    const started = resolve(process.cwd(), "test/workers/.work/bail-started");

    mkdirSync(dirname(started), { recursive: true });
    rmSync(started, { force: true });

    expect(
      run(["--workers", "2", "--bail", "bail"], { BAIL_STARTED: started })
        .statuses,
    ).toEqual(["fails: fail", "slow: pass", "after the bail: skipped"]);
  });

  it("stops the other workers when a hook fails under --bail", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/bail-hook");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test" };\n`,
    );

    const started = JSON.stringify(join(dir, "b-started"));
    const specs = {
      // Fails once b is running, b is the one test that had started
      a: `beforeAll(async () => {\n  while (!existsSync(${started})) await new Promise((r) => setTimeout(r, 10));\n  throw new Error("setup");\n});\nit("a", () => {});`,
      b: `it("b", () => {\n  writeFileSync(${started}, "");\n  return new Promise((r) => setTimeout(r, 500));\n});`,
      c: `it("c", () => {});`,
      d: `it("d", () => {});`,
    };

    for (const [name, body] of Object.entries(specs)) {
      writeFileSync(
        join(dir, `test/${name}.spec.ts`),
        `import { beforeAll, it } from "@unrift/core";\nimport { existsSync, writeFileSync } from "node:fs";\n${body}\n`,
      );
    }

    const res = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--json",
        "--bail",
        "--workers",
        "2",
      ],
      { encoding: "utf8", env: { ...process.env, CI: "" }, timeout: 20_000 },
    );

    expect(
      JSON.parse(res.stdout).results.map(
        (r: Result) => `${r.description.split("/").pop()}: ${r.status}`,
      ),
    ).toEqual([
      "a.spec.ts > [beforeAll]: fail",
      "a.spec.ts › a: skipped",
      "b.spec.ts › b: pass",
      "c.spec.ts › c: skipped",
      "d.spec.ts › d: skipped",
    ]);
  });

  it("runs a test file once on a later run, one a helper imports back too", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/circular");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "a.spec.mjs"),
      `import { it } from "@unrift/core";\nimport "./helper.mjs";\nit("a", () => {});\n`,
    );
    writeFileSync(join(dir, "helper.mjs"), `import "./a.spec.mjs";\n`);

    const twice = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { runEngine } from ${JSON.stringify(resolve(process.cwd(), "dist/esm/index.js"))};
for (let i = 0; i < 2; i++) {
  const { results } = await runEngine({ files: [${JSON.stringify(join(dir, "a.spec.mjs"))}] });
  console.log(results.length);
}`,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );

    expect(twice.stdout.trim().split("\n")).toEqual(["1", "1"]);
  });

  it("fails the file a worker died in, and the rest still run", () => {
    const errors = (args: string[]) => {
      const res = spawnRun(["--json", ...args]);
      const report = JSON.parse(res.stdout.slice(res.stdout.indexOf("{")));

      return {
        out: res.stdout,
        results: report.results.map(
          (r: {
            description: string;
            status: string;
            error?: { message: string };
          }) =>
            `${r.description.split("/").pop()}: ${r.status}${r.error ? ` (${r.error.message.replace(/\/\S*\//g, "")})` : ""}`,
        ),
      };
    };

    // process.exit() while a test runs. One matching file still gets a worker.
    const exit = errors(["--workers", "2", "exit"]);

    expect(exit.results).toEqual([
      "exit.spec.ts > [worker]: fail (process.exit(3) stopped the worker\n\nThe worker stopped while running exit.spec.ts.)",
    ]);
    expect(exit.out).toContain("log: before exit");

    // An error thrown from a timer after the test passed
    expect(errors(["--workers", "2", "crash|order-b"]).results).toEqual([
      "crash.spec.ts › leaks: pass",
      "crash.spec.ts > [worker]: fail (leaked boom\n\nThe worker stopped after running crash.spec.ts.)",
      "order-b.spec.ts › b: pass",
    ]);
  });

  it("keeps what a worker sent before it crashed, and runs every file", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/crash");
    const runWith = (specs: Record<string, string>) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(dir, "test"), { recursive: true });
      writeFileSync(
        join(dir, "unrift.config.ts"),
        `export default { testDir: "test" };\n`,
      );

      for (const [name, body] of Object.entries(specs)) {
        writeFileSync(
          join(dir, `test/${name}.spec.ts`),
          `import { it, expect, afterAll } from "@unrift/core";\nconst wait = (ms: number) => new Promise((r) => setTimeout(r, ms));\nvoid expect; void afterAll; void wait;\n${body}\n`,
        );
      }

      const res = spawnSync(
        process.execPath,
        [
          resolve(process.cwd(), "bin/unrift.mjs"),
          "--config",
          join(dir, "unrift.config.ts"),
          "--json",
          "--workers",
          "2",
        ],
        { encoding: "utf8", env: { ...process.env, CI: "" }, timeout: 20_000 },
      );

      return JSON.parse(res.stdout).results.map(
        (r: {
          description: string;
          status: string;
          error?: { message: string };
        }) =>
          `${r.description.split("/").pop()}: ${r.status}${r.error ? ` (${r.error.message.replace(/\/\S*\//g, "")})` : ""}`,
      );
    };

    // The error comes before a's results reach the main thread, c still runs
    expect(
      runWith({
        a: `it("a", () => {});\nafterAll(() => queueMicrotask(() => { throw new Error("boom"); }));`,
        b: `it("b", () => wait(200));`,
        c: `it("c", () => wait(200));`,
      }),
    ).toEqual([
      "a.spec.ts › a: pass",
      "a.spec.ts > [worker]: fail (boom\n\nThe worker stopped after running a.spec.ts.)",
      "b.spec.ts › b: pass",
      "c.spec.ts › c: pass",
    ]);

    // A timer a left throws while the same worker runs c, c says so
    expect(
      runWith({
        a: `it("a", () => { setTimeout(() => { throw new Error("from a"); }, 100); });`,
        b: `it("b", () => wait(1000));`,
        c: `it("c", () => wait(300));`,
      }),
    ).toEqual([
      "a.spec.ts › a: pass",
      "b.spec.ts › b: pass",
      "c.spec.ts > [worker]: fail (from a\n\nThe worker stopped while running c.spec.ts. It can come from a.spec.ts, which ran before it in the same worker.)",
    ]);

    // process.exit() from a timer once a's worker is done, while b still runs
    expect(
      runWith({
        // a waits so the other worker is ready and takes b
        // Exit code 0 looks like it finished, it still fails
        a: `it("a", async () => { await wait(500); setTimeout(() => process.exit(0), 300); });`,
        b: `it("b", () => wait(1500));`,
      }),
    ).toEqual([
      "a.spec.ts › a: pass",
      "a.spec.ts > [worker]: fail (process.exit(0) stopped the worker\n\nThe worker stopped after running a.spec.ts.)",
      "b.spec.ts › b: pass",
    ]);

    // a's snapshots are written though its worker dies in c
    runWith({
      a: `it("a", () => { expect(1).toMatchSnapshot(); expect(2).toMatchInlineSnapshot(); });`,
      b: `it("b", () => wait(300));`,
      c: `it("c", () => process.exit(3));`,
    });

    expect(
      readFileSync(join(dir, "test/__snapshots__/a.spec.ts.snap"), "utf8"),
    ).toContain("1");
    expect(readFileSync(join(dir, "test/a.spec.ts"), "utf8")).toContain(
      "toMatchInlineSnapshot(`2`)",
    );
  });

  it("reports a worker that stops outside a file, and keeps the rest", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/outside");
    const runWith = (setup: string, specs: Record<string, string>) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(dir, "test"), { recursive: true });
      writeFileSync(join(dir, "setup.mjs"), setup);
      writeFileSync(
        join(dir, "unrift.config.ts"),
        `export default { testDir: "test", matchers: [${JSON.stringify(join(dir, "setup.mjs"))}] };\n`,
      );

      for (const [name, body] of Object.entries(specs)) {
        writeFileSync(
          join(dir, `test/${name}.spec.ts`),
          `import { it, expect, mock } from "@unrift/core";\nimport { writeFileSync } from "node:fs";\nconst wait = (ms: number) => new Promise((r) => setTimeout(r, ms));\nvoid expect; void mock; void writeFileSync; void wait;\n${body}\n`,
        );
      }

      const res = spawnSync(
        process.execPath,
        [
          resolve(process.cwd(), "bin/unrift.mjs"),
          "--config",
          join(dir, "unrift.config.ts"),
          "--json",
          "--workers",
          "2",
        ],
        { encoding: "utf8", env: { ...process.env, CI: "" }, timeout: 20_000 },
      );

      return {
        status: res.status,
        stderr: res.stderr,
        results: JSON.parse(res.stdout).results.map(
          (r: {
            description: string;
            status: string;
            error?: { message: string };
          }) =>
            `${r.description.split("/").pop()}: ${r.status}${r.error ? ` (${r.error.message.replace(/\/\S*\//g, "")})` : ""}`,
        ),
      };
    };

    // A new worker takes over from a and runs c. b still reports.
    const replaced = runWith("", {
      // a waits so the other worker took b
      a: `it("a", async () => { await wait(500); process.exit(2); });`,
      b: `it("b", async () => { await wait(1000); expect(1).toBe(2); });`,
      c: `it("c", () => wait(500));`,
    }).results;

    expect([replaced[0], replaced[2]]).toEqual([
      "a.spec.ts > [worker]: fail (process.exit(2) stopped the worker\n\nThe worker stopped while running a.spec.ts.)",
      "c.spec.ts › c: pass",
    ]);
    expect(replaced[1]).toMatch(/^b\.spec\.ts › b: fail/);

    // An error right after the last file's afterAll. One file, one worker.
    const late = runWith(
      `import { afterAll } from "@unrift/core";\nafterAll(() => { setImmediate(() => { throw new Error("late"); }); });\n`,
      { a: `it("a", () => {});` },
    );

    expect(late.status).toBe(1);

    // Each worker stops in its first file, from the matchers module
    const early = runWith(
      `setImmediate(() => { throw new Error("early"); });\n`,
      { a: `it("a", () => {});`, b: `it("b", () => {});` },
    );

    // The matchers module runs with each file, what it throws is that file's
    expect(early.results).toEqual([
      "a.spec.ts > [worker]: fail (early\n\nThe worker stopped while running a.spec.ts.)",
      "b.spec.ts > [worker]: fail (early\n\nThe worker stopped while running b.spec.ts.)",
    ]);

    // A timer's error after its worker's last file, while no other worker
    // runs, still fails the run like without workers
    const timer = runWith("", {
      a: `it("a", () => { setTimeout(() => { throw new Error("timer"); }, 100); });`,
      b: `it("b", () => {});`,
    });

    expect(timer.status).toBe(1);
    expect(timer.results).toEqual([
      "a.spec.ts › a: pass",
      "a.spec.ts > [worker]: fail (timer\n\nThe worker stopped after running a.spec.ts.)",
      "b.spec.ts › b: pass",
    ]);

    // One that never exits is stopped, and says so
    const open = runWith("", {
      a: `it("a", () => { setInterval(() => {}, 1000); });`,
    });

    expect([open.status, open.results]).toEqual([0, ["a.spec.ts › a: pass"]]);
    expect(open.stderr).toMatch(
      /A worker was still running 1000ms after \S*\/test\/a\.spec\.ts, a test left a timer, socket or other handle open\. It was stopped\./,
    );

    // A result that can't be sent fails the file, the worker doesn't wait
    // on it forever
    const unsent = runWith("", {
      a: `process.on("unhandledRejection", () => {});\nit("a", () => { const e = new Error("odd"); Object.defineProperty(e, "name", { value: () => 1 }); throw e; });`,
      b: `it("b", () => {});`,
    });

    expect(unsent.status).toBe(1);
    expect(unsent.results).toEqual([
      "a.spec.ts › a: fail (odd)",
      "b.spec.ts › b: pass",
    ]);

    // Fake timers a test left on don't stop its worker from finishing
    expect(
      runWith("", {
        a: `it("a", () => { mock.useFakeTimers(); });`,
        b: `it("b", () => {});`,
      }).results,
    ).toEqual(["a.spec.ts › a: pass", "b.spec.ts › b: pass"]);
    expect(late.results).toEqual([
      "root > [worker]: fail (late\n\nThe worker stopped after its last file. It can come from a.spec.ts, which ran before it in the same worker.)",
      "a.spec.ts › a: pass",
    ]);
  });

  it("keeps output written after a file's tests with that file", () => {
    const out = spawnRun(["--workers", "2", "late"]).stdout;

    // late-1 logged first, but it comes after late-0 like its tests do
    expect(out.split("\n").filter((line) => line.startsWith("log:"))).toEqual([
      "log: first",
      "log: late",
    ]);
  });

  it("keeps a timer's output with its file once the worker runs another", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/timer");
    // a finishes first and its worker takes c, a's timer logs while c runs
    const specs = {
      a: `it("a", () => { setTimeout(() => console.log("log: a timer"), 200); });`,
      b: `it("b", async () => { await wait(1000); console.log("log: b"); });`,
      c: `it("c", async () => { await wait(500); console.log("log: c"); });`,
    };

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test" };\n`,
    );

    for (const [name, body] of Object.entries(specs)) {
      writeFileSync(
        join(dir, `test/${name}.spec.ts`),
        `import { it } from "@unrift/core";\nconst wait = (ms: number) => new Promise((r) => setTimeout(r, ms));\nvoid wait;\n${body}\n`,
      );
    }

    const { stdout, stderr } = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--workers",
        "2",
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    // a was printed already, so it goes out right away, not with c
    expect(
      stdout.split("\n").filter((line) => line.startsWith("log:")),
    ).toEqual(["log: a timer", "log: b", "log: c"]);
    // With a note that it's a's, not c's
    expect(
      stderr.split("\n").filter((line) => line.startsWith("Output from")),
    ).toEqual([
      "Output from test/a.spec.ts after its tests were done. Did a test leave a timer running?",
    ]);
  });

  it("keeps the snapshots of a test stalled in its afterEach", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/stalled-snap");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test" };\n`,
    );
    // Stalls after its body passed, like a throw there it fails the test
    writeFileSync(
      join(dir, "test/a.spec.ts"),
      `import { it, expect, afterEach } from "@unrift/core";\nafterEach(() => { if (process.env.STALL) return new Promise(() => {}); });\nit("keeps", () => expect(1).toMatchSnapshot());\n`,
    );
    // Outside a test, even right after one was given up on
    writeFileSync(
      join(dir, "test/b.spec.ts"),
      `import { it, expect, beforeAll } from "@unrift/core";\nlet threw = false;\nbeforeAll(() => { try { expect(5).toMatchSnapshot(); } catch { threw = true; } });\nit("throws", () => expect(threw).toBe(true));\n`,
    );

    const snap = join(dir, "test/__snapshots__/a.spec.ts.snap");
    const run = (env: Record<string, string>, ...args: string[]) =>
      JSON.parse(
        spawnSync(
          process.execPath,
          [
            resolve(process.cwd(), "bin/unrift.mjs"),
            "--config",
            join(dir, "unrift.config.ts"),
            "--json",
            ...args,
          ],
          {
            encoding: "utf8",
            env: { ...process.env, CI: "", UNRIFT_STALL_MS: "200", ...env },
            timeout: 20_000,
          },
        ).stdout,
      ).results.map(
        (r: { description: string; status: string }) =>
          `${r.description.split("/").pop()}: ${r.status}`,
      );

    run({});
    expect(readFileSync(snap, "utf8")).toContain("keeps 1");

    const expected = ["a.spec.ts › keeps: fail", "b.spec.ts › throws: pass"];

    expect(run({ STALL: "1" }, "-u")).toEqual(expected);
    expect(readFileSync(snap, "utf8")).toContain("keeps 1");
    expect(run({ STALL: "1" }, "-u", "--workers", "2")[0]).toBe(expected[0]);
    expect(readFileSync(snap, "utf8")).toContain("keeps 1");
  });

  it("fails a file left waiting on what can never settle, and runs the rest", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/stalled");
    const specs = {
      // Nothing keeps the process going, Node would exit as if it passed
      hook: `import { beforeAll, it } from "@unrift/core";\nbeforeAll(() => new Promise(() => {}));\nit("x", () => {});\n`,
      test: `import { it } from "@unrift/core";\nit("before", () => {});\nit("stuck", () => new Promise(() => {}));\nit("after", () => {});\n`,
      top: `await new Promise(() => {});\n`,
      // An unref'd timer doesn't keep Node going, but it fires
      unref: `import { it } from "@unrift/core";\nit("waits", () => new Promise((r) => setTimeout(r, 50).unref()));\n`,
      // Given up on before its timer fires: nothing more of it runs, not in
      // the next file's time either
      zombie: `import { beforeAll, it } from "@unrift/core";\nbeforeAll(() => new Promise((r) => setTimeout(r, 600).unref()));\nit("never runs", () => { globalThis.zombie = true; });\n`,
      // Its import resumes, what it registers then goes nowhere
      zimport: `import { it } from "@unrift/core";\nawait new Promise((r) => setTimeout(r, 600).unref());\nit("late", () => { globalThis.zombie = true; });\n`,
      // Resumes too, its snapshot isn't written
      zsnap: `import { it, expect } from "@unrift/core";\nit("snap", async () => { await new Promise((r) => setTimeout(r, 600).unref()); expect(1).toMatchSnapshot(); });\n`,
      zz: `import { it, expect } from "@unrift/core";\nit("after", async () => { await new Promise((r) => setTimeout(r, 1200)); expect(globalThis.zombie).toBeUndefined(); });\n`,
      // Real work an unref'd timer starts while it waits isn't a stall
      io: `import { it } from "@unrift/core";\nit("works", async () => { await new Promise((r) => setTimeout(r, 100).unref()); await new Promise((r) => setTimeout(r, 300)); });\n`,
      // Real timers again in the next file, its fetch body reads
      fake: `import { it, mock } from "@unrift/core";\nit("left on", () => { mock.useFakeTimers({ toFake: ["setTimeout", "queueMicrotask", "process.nextTick"] }); });\n`,
      fetch: `import { it, expect } from "@unrift/core";\nit("reads", async () => { await new Promise((r) => setTimeout(r, 5)); expect(await new Response("ok").text()).toBe("ok"); });\n`,
      // Only the results decide the exit code
      code: `import { it } from "@unrift/core";\nit("sets it", () => { process.exitCode = 1; });\n`,
    };

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test" };\n`,
    );

    for (const [name, body] of Object.entries(specs)) {
      writeFileSync(join(dir, `test/${name}.spec.ts`), body);
    }

    const run = (...args: string[]) => {
      const res = spawnSync(
        process.execPath,
        [
          resolve(process.cwd(), "bin/unrift.mjs"),
          "--config",
          join(dir, "unrift.config.ts"),
          "--json",
          ...args,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, CI: "", UNRIFT_STALL_MS: "200" },
          timeout: 20_000,
        },
      );

      return {
        status: res.status,
        results: JSON.parse(res.stdout).results.map(
          (r: { description: string; status: string }) =>
            `${r.description.split("/").pop()}: ${r.status}`,
        ),
      };
    };
    const expected = {
      status: 1,
      results: [
        "code.spec.ts › sets it: pass",
        "fake.spec.ts › left on: pass",
        "fetch.spec.ts › reads: pass",
        "hook.spec.ts > [stalled]: fail",
        "hook.spec.ts › x: skipped",
        "io.spec.ts › works: pass",
        "test.spec.ts › before: pass",
        "test.spec.ts › stuck: fail",
        "test.spec.ts › after: skipped",
        "top.spec.ts > [import]: fail",
        "unref.spec.ts › waits: pass",
        "zimport.spec.ts > [import]: fail",
        "zombie.spec.ts > [stalled]: fail",
        "zombie.spec.ts › never runs: skipped",
        "zsnap.spec.ts › snap: fail",
        "zz.spec.ts › after: pass",
      ],
    };

    expect(run()).toEqual(expected);
    expect(existsSync(join(dir, "test/__snapshots__"))).toBe(false);
    expect(run("--workers", "2")).toEqual(expected);
    expect(existsSync(join(dir, "test/__snapshots__"))).toBe(false);

    // Printed under its file, and named with it in the failures
    const printed = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "test/hook.spec.ts",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, CI: "", UNRIFT_STALL_MS: "200" },
        timeout: 20_000,
      },
    ).stdout.replace(/\x1b\[[0-9;]*m/g, "");

    expect(printed).toMatch(
      /✘ \S*test\/hook\.spec\.ts \(1 failed, 1 skipped\)/,
    );
    expect(printed).toContain("   ✘ [stalled]");
    expect(printed).toMatch(/1\) \S*test\/hook\.spec\.ts › \[stalled\]/);

    // Alone, the file that set process.exitCode passes the run
    expect(run("test/code.spec.ts").status).toBe(0);
    expect(run("test/code.spec.ts", "--workers", "2").status).toBe(0);
  });

  it("gives each test file a CommonJS import() target the same way", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/lazy-cjs");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    mkdirSync(join(dir, "cjs-pkg"));
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./setup.mts"] };\n`,
    );
    // CommonJS by its package, not its extension, and not loaded yet when
    // the first test file is bundled
    writeFileSync(
      join(dir, "cjs-pkg/package.json"),
      `{ "type": "commonjs" }\n`,
    );
    // Written as an ES module: Node and the bundle give it a different
    // default, it stays bundled
    writeFileSync(
      join(dir, "cjs-pkg/state.ts"),
      `export default { count: 0 };\n`,
    );
    // CommonJS: shared, imported the way Node will load it, not as an ES
    // module before a hook has loaded it
    writeFileSync(
      join(dir, "cjs-pkg/real.ts"),
      `module.exports = Object.assign({}, { real: 1 });\n`,
    );
    writeFileSync(
      join(dir, "setup.mts"),
      `import { beforeEach } from "@unrift/core";\nbeforeEach(async () => {\n  await import("./cjs-pkg/state.ts");\n  await import("./cjs-pkg/real.ts");\n});\n`,
    );

    for (const name of ["a", "b"]) {
      writeFileSync(
        join(dir, `test/${name}.spec.ts`),
        `import { it, expect } from "@unrift/core";\nimport state from "../cjs-pkg/state.ts";\nimport { real } from "../cjs-pkg/real.ts";\nit("${name}", () => expect([state, real]).toEqual([{ count: 0 }, 1]));\n`,
      );
    }

    for (const args of [[], ["--workers", "2"]]) {
      const { status, stdout } = spawnSync(
        process.execPath,
        [
          resolve(process.cwd(), "bin/unrift.mjs"),
          "--config",
          join(dir, "unrift.config.ts"),
          "--json",
          ...args,
        ],
        {
          encoding: "utf8",
          cwd: dir,
          env: { ...process.env, CI: "" },
          timeout: 20_000,
        },
      );

      expect([status, JSON.parse(stdout).passed]).toEqual([0, 2]);
    }
  });

  it("bundles an import() target that imports the matchers module back", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/reach-back");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./setup.ts"] };\n`,
    );
    // Shared, fixtures.ts would keep the first file's copy of setup.ts
    writeFileSync(
      join(dir, "setup.ts"),
      `import { beforeEach } from "@unrift/core";\nexport const db: string[] = [];\nexport const seedLater = () => import("./outer.ts");\nbeforeEach(() => {\n  db.length = 0;\n});\n`,
    );
    // Two import()s away, Node would run outer.ts's unbundled
    writeFileSync(
      join(dir, "outer.ts"),
      `export const loadSeed = async () => (await import("./fixtures.ts")).seed();\n`,
    );
    writeFileSync(
      join(dir, "fixtures.ts"),
      `import { db } from "./setup.ts";\nexport const seed = () => db.push("row");\n`,
    );

    for (const name of ["a", "b"]) {
      writeFileSync(
        join(dir, `test/${name}.spec.ts`),
        `import { it, expect } from "@unrift/core";\nimport { db } from "../setup.ts";\nimport { loadSeed } from "../outer.ts";\nit("${name}", async () => {\n  await loadSeed();\n  expect(db).toEqual(["row"]);\n});\n`,
      );
    }

    const { status, stdout } = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--json",
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    expect([status, JSON.parse(stdout).passed]).toEqual([0, 2]);
  });

  it("shares a file one matchers module imports, whatever another of the same name reaches it by", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/two-matchers");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./setup.mjs", "./setup.ts"] };\n`,
    );
    writeFileSync(
      join(dir, "setup.mjs"),
      `import { beforeEach } from "@unrift/core";\nexport const later = () => import("./store.ts");\nbeforeEach(async () => {\n  (await import("./counter.ts")).counter.n++;\n});\n`,
    );
    // Only setup.mjs's import() reaches it: shared once the graph of both builds
    writeFileSync(
      join(dir, "counter.ts"),
      `export const counter = { n: 0 };\n`,
    );
    writeFileSync(
      join(dir, "setup.ts"),
      `import { beforeEach } from "@unrift/core";\nimport { store } from "./store.ts";\nbeforeEach(() => {\n  store.items.length = 0;\n  store.items.push("seed");\n});\n`,
    );
    writeFileSync(
      join(dir, "store.ts"),
      `import { name } from "./db.ts";\nexport const store = { items: [] as string[], name };\n`,
    );
    writeFileSync(join(dir, "db.ts"), `export const name = () => "real";\n`);
    // Mocked, store.ts is still the one setup.ts seeds
    writeFileSync(
      join(dir, "test/a.spec.ts"),
      `import { it, expect, mock } from "@unrift/core";\nimport { store } from "../store.ts";\nimport { counter } from "../counter.ts";\nmock.module("../db.ts", () => ({ name: () => "mocked" }));\nit("a", () => expect([store.items, counter.n]).toEqual([["seed"], 1]));\n`,
    );

    const { status, stdout } = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--json",
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    expect([status, JSON.parse(stdout).passed]).toEqual([0, 1]);
  });

  it("shares what the others' import() reaches when one matchers module doesn't build", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/one-broken");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./optional.ts", "./setup.ts"] };\n`,
    );
    // Its import() of a file that isn't there doesn't build, Node never runs it
    writeFileSync(
      join(dir, "optional.ts"),
      `export const local = () => import("./local-overrides.ts");\n`,
    );
    writeFileSync(
      join(dir, "setup.ts"),
      `import { beforeEach } from "@unrift/core";\nbeforeEach(async () => {\n  (await import("./counter.ts")).counter.n++;\n});\n`,
    );
    writeFileSync(
      join(dir, "counter.ts"),
      `export const counter = { n: 0 };\n`,
    );
    writeFileSync(
      join(dir, "test/a.spec.ts"),
      `import { it, expect } from "@unrift/core";\nimport { counter } from "../counter.ts";\nit("a", () => expect(counter.n).toBe(1));\n`,
    );

    const { status, stdout } = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--json",
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    expect([status, JSON.parse(stdout).passed]).toEqual([0, 1]);
  });

  it("bundles an import() target that imports a matchers package by its name, listed first", () => {
    // Not under the test dir: its link to this package would lead back in
    const dir = join(tmpdir(), `unrift-pkg-back-${process.pid}`);

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    // A workspace package, linked in: its real path isn't in node_modules
    mkdirSync(join(dir, "packages/pkg-matchers"), { recursive: true });
    mkdirSync(join(dir, "node_modules/@unrift"), { recursive: true });
    // A project of its own, its bundles find its packages
    writeFileSync(
      join(dir, "package.json"),
      `{ "name": "pkg-back", "type": "module" }\n`,
    );
    symlinkSync(process.cwd(), join(dir, "node_modules/@unrift/core"));
    symlinkSync(
      join(dir, "packages/pkg-matchers"),
      join(dir, "node_modules/pkg-matchers"),
    );
    writeFileSync(
      join(dir, "packages/pkg-matchers/package.json"),
      `{ "name": "pkg-matchers", "type": "module", "exports": "./index.js" }\n`,
    );
    writeFileSync(
      join(dir, "packages/pkg-matchers/index.js"),
      `export const db = [];\n`,
    );
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["pkg-matchers", "./setup.ts"] };\n`,
    );
    writeFileSync(
      join(dir, "setup.ts"),
      `import { beforeEach } from "@unrift/core";\nbeforeEach(async () => {\n  (await import("./fixtures.ts")).reset();\n});\n`,
    );
    // Shared, it would keep the first file's copy of pkg-matchers
    writeFileSync(
      join(dir, "fixtures.ts"),
      `import { db } from "pkg-matchers";\nexport const reset = () => void (db.length = 0);\nexport const seed = () => db.push("row");\n`,
    );

    for (const name of ["a", "b"]) {
      writeFileSync(
        join(dir, `test/${name}.spec.ts`),
        `import { it, expect } from "@unrift/core";\nimport { db } from "pkg-matchers";\nimport { seed } from "../fixtures.ts";\nit("${name}", () => {\n  seed();\n  expect(db).toEqual(["row"]);\n});\n`,
      );
    }

    const { status, stdout } = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--json",
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    rmSync(dir, { recursive: true, force: true });
    expect([status, JSON.parse(stdout).passed]).toEqual([0, 2]);
  });

  it("bundles an import() target that adds hooks, for each test file", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/lazy-hooks");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./setup.ts"] };\n`,
    );
    // Never run, it's only named
    writeFileSync(
      join(dir, "setup.ts"),
      `export const loadDb = () => import("./db-hooks.ts");\n`,
    );
    // Shared, its hook would run for the first test file only
    writeFileSync(
      join(dir, "db-hooks.ts"),
      `import { beforeEach } from "@unrift/core";\nexport const db = { rows: [] as string[] };\nbeforeEach(() => {\n  db.rows = ["seed"];\n});\n`,
    );

    for (const name of ["a", "b"]) {
      writeFileSync(
        join(dir, `test/${name}.spec.ts`),
        `import { it, expect } from "@unrift/core";\nimport { db } from "../db-hooks.ts";\nit("${name}", () => {\n  expect(db.rows).toEqual(["seed"]);\n  db.rows.push("dirty");\n});\n`,
      );
    }

    const { status, stdout } = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--json",
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    expect([status, JSON.parse(stdout).passed]).toEqual([0, 2]);
  });

  it("doesn't share an import() target that imports unrift by any name", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/lazy-unrift");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "setup.ts"),
      `export const a = () => import("./by-name.ts");\nexport const b = () => import("./by-core.ts");\nexport const c = () => import("./plain.ts");\n`,
    );
    // The name users import, and the package it re-exports
    writeFileSync(
      join(dir, "by-name.ts"),
      `import { beforeEach } from "unrift";\nbeforeEach(() => {});\n`,
    );
    writeFileSync(
      join(dir, "by-core.ts"),
      `import { beforeEach } from "@unrift/core";\nbeforeEach(() => {});\n`,
    );
    writeFileSync(join(dir, "plain.ts"), `export const n = 1;\n`);

    const setup = JSON.stringify(join(dir, "setup.ts"));
    const { stdout } = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { importGraph } from ${JSON.stringify(resolve(process.cwd(), "dist/esm/utils/transform.js"))};
const { files } = await importGraph([${setup}], [${setup}]);
console.log(JSON.stringify(files.map((f) => f.split("/").pop()).sort()));`,
      ],
      { encoding: "utf8", cwd: dir, timeout: 20_000 },
    );

    expect(JSON.parse(stdout)).toEqual(["plain.ts", "setup.ts"]);
  });

  it("doesn't share an import() target Node loaded under another file's mock.fs", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/lazy-mock-fs");
    const config = join(dir, "unrift.config.ts");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      config,
      `export default { testDir: "test", matchers: ["./setup.ts"] };\n`,
    );
    // First loaded during a.spec.ts, its node:fs is the fake one for good
    writeFileSync(
      join(dir, "setup.ts"),
      `import { beforeEach } from "@unrift/core";\nbeforeEach(async () => {\n  await import("./fixtures.ts");\n});\n`,
    );
    writeFileSync(
      join(dir, "fixtures.ts"),
      `import { existsSync } from "node:fs";\nexport const has = (p: string) => existsSync(p);\n`,
    );
    writeFileSync(
      join(dir, "test/a.spec.ts"),
      `import { it, expect, mock, beforeAll, afterAll } from "@unrift/core";\nlet fs: { restore(): void };\nbeforeAll(() => {\n  fs = mock.fs({ "/fake/x": "1" });\n});\nafterAll(() => fs.restore());\nit("a", async () => {\n  expect((await import("node:fs")).existsSync("/fake/x")).toBe(true);\n});\n`,
    );
    // Mocks nothing, it gets the real one
    writeFileSync(
      join(dir, "test/b.spec.ts"),
      `import { it, expect } from "@unrift/core";\nimport { has } from "../fixtures.ts";\nit("b", () => expect(has(${JSON.stringify(config)})).toBe(true));\n`,
    );

    const { status, stdout } = spawnSync(
      process.execPath,
      [resolve(process.cwd(), "bin/unrift.mjs"), "--config", config, "--json"],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    expect([status, JSON.parse(stdout).passed]).toEqual([0, 2]);
  });

  it("bundles an import() target that re-exports a type", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/type-export");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./setup.ts"] };\n`,
    );
    writeFileSync(
      join(dir, "setup.ts"),
      `export const later = () => import("./barrel.ts");\n`,
    );
    // Compiled on its own, Shape stays a name Node can't find in types.ts
    writeFileSync(
      join(dir, "barrel.ts"),
      `export { Shape, real } from "./types.ts";\nexport const make = () => 2;\n`,
    );
    writeFileSync(
      join(dir, "types.ts"),
      `export interface Shape { n: number }\nexport const real = 1;\n`,
    );
    writeFileSync(
      join(dir, "test/a.spec.ts"),
      `import { it, expect } from "@unrift/core";\nimport { make, real } from "../barrel.ts";\nit("a", () => expect(make() + real).toBe(3));\n`,
    );

    const { status, stdout } = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--json",
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    expect([status, JSON.parse(stdout).passed]).toEqual([0, 1]);
  });

  it("mocks what an import() target imports, whatever ran before", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/lazy-mock");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./setup.ts"] };\n`,
    );
    // Node loads it before each test, before the files that mock
    writeFileSync(
      join(dir, "setup.ts"),
      `import { beforeEach } from "@unrift/core";\nbeforeEach(async () => {\n  (await import("./fixtures.ts")).bump();\n});\n`,
    );
    writeFileSync(
      join(dir, "fixtures.ts"),
      `import { hostname } from "node:os";\nimport { name } from "./db.ts";\nimport { state } from "./state.ts";\nexport const who = () => name();\nexport const host = () => hostname();\nexport const bump = () => state.n++;\n`,
    );
    writeFileSync(join(dir, "db.ts"), `export const name = () => "real";\n`);
    // A word in a comment or string isn't CommonJS, it's still shared
    writeFileSync(
      join(dir, "state.ts"),
      `// Tests that require a counter use this\nexport const state = { n: 0, note: "require exports." };\n`,
    );
    writeFileSync(
      join(dir, "test/a.spec.ts"),
      `import { it, expect } from "@unrift/core";\nimport { who } from "../fixtures.ts";\nit("a", () => expect(who()).toBe("real"));\n`,
    );
    // Mocked, it gets the mock. What doesn't reach the mock is still shared.
    writeFileSync(
      join(dir, "test/b.spec.ts"),
      `import { it, expect, mock } from "@unrift/core";\nimport { who } from "../fixtures.ts";\nimport { state } from "../state.ts";\nmock.module("../db.ts", () => ({ name: () => "mocked" }));\nit("b", () => expect([who(), state.n > 0]).toEqual(["mocked", true]));\n`,
    );
    writeFileSync(
      join(dir, "test/c.spec.ts"),
      `import { it, expect, mock } from "@unrift/core";\nimport { host } from "../fixtures.ts";\nmock.module("node:os", () => ({ hostname: () => "mocked" }));\nit("c", () => expect(host()).toBe("mocked"));\n`,
    );

    const { status, stdout } = spawnSync(
      process.execPath,
      [
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        join(dir, "unrift.config.ts"),
        "--json",
      ],
      {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, CI: "" },
        timeout: 20_000,
      },
    );

    expect([status, JSON.parse(stdout).passed]).toEqual([0, 3]);
  });

  it("mocks what an import() target newly imports on a second run", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/lazy-mock-again");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    // Shared by the hook's own import, its import() target gets to it later
    writeFileSync(
      join(dir, "setup.ts"),
      `import { beforeEach } from "@unrift/core";\nimport { name } from "./db.ts";\nbeforeEach(async () => {\n  void name;\n  await import("./fixtures.ts");\n});\n`,
    );
    writeFileSync(join(dir, "db.ts"), `export const name = () => "real";\n`);
    writeFileSync(
      join(dir, "fixtures.ts"),
      `import { other } from "./helper.ts";\nexport const who = () => other();\n`,
    );
    writeFileSync(
      join(dir, "helper.ts"),
      `export const other = () => "plain";\n`,
    );
    writeFileSync(
      join(dir, "test/a.spec.ts"),
      `import { it, expect, mock } from "@unrift/core";\nimport { who } from "../fixtures.ts";\nmock.module("../db.ts", () => ({ name: () => "mocked" }));\nit("a", () => expect(["plain", "mocked"]).toContain(who()));\n`,
    );

    const twice = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { runEngine } from ${JSON.stringify(resolve(process.cwd(), "dist/esm/index.js"))};
import { writeFileSync } from "node:fs";
const dir = ${JSON.stringify(dir)};
const run = async () => (await runEngine({ files: [dir + "/test/a.spec.ts"], matchers: [dir + "/setup.ts"] })).results.map((r) => r.status).join();
console.log(await run());
writeFileSync(dir + "/helper.ts", 'import { name } from "./db.ts";\\nexport const other = () => name();\\n');
console.log(await run());`,
      ],
      { encoding: "utf8", cwd: dir, timeout: 20_000 },
    );

    expect(twice.stdout.trim().split("\n")).toEqual(["pass", "pass"]);
  });

  it("shares what a matchers hook imports with import() with the test, TypeScript compiled", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/lazy");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./setup.ts"] };\n`,
    );
    // An enum, imports without an extension and with .js for .ts, like a
    // TypeScript project. In a package with no type: Node would strip it to
    // tell an ES module from CommonJS, and fail on the enum.
    mkdirSync(join(dir, "lib"));
    writeFileSync(join(dir, "lib/package.json"), `{ "name": "lib" }\n`);
    writeFileSync(join(dir, "lib/kind.ts"), `export enum Kind { A = "a" }\n`);
    writeFileSync(join(dir, "label.ts"), `export const label = "l";\n`);
    // An import only used as a type, without `import type`, and a decorator:
    // Node's type stripping keeps the one and can't run the other
    writeFileSync(
      join(dir, "types.ts"),
      `export interface Shape { n: number }\n`,
    );
    writeFileSync(
      join(dir, "state.ts"),
      `import { Kind } from "./lib/kind";\nimport { label } from "./label.js";\nimport { Shape } from "./types.ts";\nconst tag = (c: unknown) => c;\n@tag class Box {}\nvoid Box;\nexport const state: Shape & { kind: Kind; label: string } = { n: 0, kind: Kind.A, label };\n`,
    );
    // Only the bundle resolves a tsconfig path: an import() of it, never
    // run, isn't shared, the test bundles it like before
    writeFileSync(
      join(dir, "tsconfig.json"),
      `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./*"] } } }\n`,
    );
    writeFileSync(join(dir, "user.ts"), `export const user = "u";\n`);
    writeFileSync(
      join(dir, "fixtures.ts"),
      `import { user } from "@/user";\nexport const fixture = user;\n`,
    );
    // Told apart like Node does in a package with no type: CommonJS with
    // import( at a line's start and an import in a comment, and an ES module
    // with only a top-level await
    writeFileSync(
      join(dir, "lib/cjs.ts"),
      `const os: unknown = require("node:os");\nexports.k = require("./kind").Kind.A;\nasync function later() {\n  return (\n    import("node:path")\n  );\n}\n/*\nimport { old } from "./old";\n*/\nexports.n = 1;\nvoid later;\nvoid os;\n`,
    );
    writeFileSync(
      join(dir, "lib/tla.ts"),
      `const x: number = await Promise.resolve(1);\n(globalThis as { tla?: number }).tla = x;\n`,
    );
    // CommonJS with a decorator, which V8 can't parse yet
    writeFileSync(
      join(dir, "lib/deco.ts"),
      `const tag = (c: unknown) => c;\n@tag class A {}\nvoid A;\nmodule.exports = { deco: 1 };\n`,
    );
    // A folder by its package.json main, only the bundle finds that: an
    // import() of it, never run, isn't shared
    mkdirSync(join(dir, "pkgdir"));
    writeFileSync(
      join(dir, "pkgdir/package.json"),
      `{ "main": "./main.ts" }\n`,
    );
    writeFileSync(join(dir, "pkgdir/main.ts"), `export const v = "m";\n`);
    writeFileSync(
      join(dir, "helpers.ts"),
      `import { v } from "./pkgdir";\nexport const h = v;\n`,
    );
    // Only a bundle gives an ES module __dirname, and finds a JS file's
    // import without its extension: import() targets the test bundles
    writeFileSync(
      join(dir, "esm-dir.ts"),
      `export const where = __dirname.length > 0;\n`,
    );
    writeFileSync(join(dir, "dep.js"), `export const d = "d";\n`);
    writeFileSync(
      join(dir, "plain.js"),
      `import { d } from "./dep";\nexport const p = d;\n`,
    );
    // An import() target whose own import() reaches a tsconfig path
    writeFileSync(
      join(dir, "outer.ts"),
      `export const later = async () => (await import("./fixtures.ts")).fixture;\n`,
    );
    // require.resolve in an ES module, only the bundle gives it require
    writeFileSync(
      join(dir, "paths.ts"),
      `export const where = () => require.resolve("node:path");\n`,
    );
    // A folder by name, its index.ts
    mkdirSync(join(dir, "lib/utils"));
    writeFileSync(join(dir, "lib/utils/index.ts"), `exports.u = 1;\n`);
    writeFileSync(join(dir, "lib/a.ts"), `exports.u = require("./utils").u;\n`);
    // Its own __dirname, Node runs that: shared
    writeFileSync(
      join(dir, "dir-state.ts"),
      `import { dirname } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst __dirname = dirname(fileURLToPath(import.meta.url));\nexport const ds = { n: 0, dir: __dirname.length > 0 };\n`,
    );
    // TypeScript drops a `declare`, so require is still the bundle's
    writeFileSync(
      join(dir, "declared.ts"),
      `declare const require: { resolve(id: string): string };\nexport const found = () => require.resolve("node:path");\n`,
    );
    // Declared, but not for the file: a global in a declare block, and a
    // function's own require
    writeFileSync(
      join(dir, "global-dir.ts"),
      `declare global {\n  var __dirname: string;\n}\nexport const gd = () => __dirname.length > 0;\n`,
    );
    writeFileSync(
      join(dir, "local-require.ts"),
      `export function helper() {\n  const require = 1;\n  return require;\n}\nexport const lr = () => typeof require.resolve;\n`,
    );
    // A name the CommonJS lexer can't see, only the bundle links it
    writeFileSync(
      join(dir, "legacy.cjs"),
      `function make() {\n  return { helper: () => "h" };\n}\nmodule.exports = make();\n`,
    );
    writeFileSync(
      join(dir, "lazy-legacy.ts"),
      `import { helper } from "./legacy.cjs";\nexport const lh = () => helper();\n`,
    );
    // An import() in CommonJS JavaScript finds no file without its
    // extension, like an ES module's
    writeFileSync(join(dir, "b.js"), `export const v = 1;\n`);
    writeFileSync(
      join(dir, "helper-lazy.cjs"),
      `exports.load = () => import("./b");\n`,
    );
    // TypeScript compiled to CommonJS keeps an import() an import(): a
    // property Node's lexer can't see, only the bundle gives it
    writeFileSync(
      join(dir, "b-obj.cjs"),
      `const o = {};\no.x = 1;\nmodule.exports = o;\n`,
    );
    writeFileSync(
      join(dir, "lazy-cts.cts"),
      `exports.f = () => import("./b-obj.cjs");\n`,
    );
    // A typed binding of its own require, shared
    writeFileSync(
      join(dir, "typed-require.ts"),
      `import { createRequire } from "node:module";\nconst require: NodeRequire = createRequire(import.meta.url);\nexport const tr = { n: 0, ok: typeof require.resolve };\n`,
    );
    // A cycle through an import()
    writeFileSync(
      join(dir, "cycle-a.ts"),
      `export const a = 1;\nexport const heavy = () => import("./cycle-b.ts");\n`,
    );
    writeFileSync(
      join(dir, "cycle-b.ts"),
      `import { a } from "./cycle-a.ts";\nexport const b = a;\n`,
    );
    writeFileSync(
      join(dir, "setup.ts"),
      `import { beforeEach } from "@unrift/core";\nimport cjs from "./lib/cjs.ts";\nimport { createRequire } from "node:module";\nconst deco = createRequire(import.meta.url)("./lib/deco.ts");\nimport libA from "./lib/a.ts";\nimport "./lib/tla.ts";\nimport { a } from "./cycle-a.ts";\nexport const load = () => import("./fixtures.ts");\nexport const helpers = () => import("./helpers.ts");\nexport const more = () => [import("./esm-dir.ts"), import("./plain.js"), import("./outer.ts"), import("./paths.ts"), import("./declared.ts"), import("./global-dir.ts"), import("./local-require.ts"), import("./lazy-legacy.ts"), import("./helper-lazy.cjs"), import("./lazy-cts.cts")];\nbeforeEach(async () => {\n  const { state } = await import("./state.ts");\n  state.n++;\n  (await import("./dir-state.ts")).ds.n++;\n  (await import("./typed-require.ts")).tr.n++;\n  (globalThis as { loaded?: unknown[] }).loaded = [libA.u, cjs.n, cjs.k, deco.deco, (globalThis as { tla?: number }).tla, a];\n});\n`,
    );
    writeFileSync(
      join(dir, "test/a.spec.ts"),
      `import { it, expect } from "@unrift/core";\nimport { state } from "../state.ts";\nimport { fixture } from "../fixtures.ts";\nimport { h } from "../helpers.ts";\nimport { ds } from "../dir-state.ts";\nimport { where } from "../esm-dir.ts";\nimport { p } from "../plain.js";\nimport { later } from "../outer.ts";\nimport { where as resolvePath } from "../paths.ts";\nimport { found } from "../declared.ts";\nimport { gd } from "../global-dir.ts";\nimport { lr } from "../local-require.ts";\nimport { lh } from "../lazy-legacy.ts";\nimport { load } from "../helper-lazy.cjs";\nimport { f as ctsF } from "../lazy-cts.cts";\nimport { tr } from "../typed-require.ts";\nit("a", () => expect([state.n, ds.n, tr.n, state.kind, state.label, fixture, h, where, p]).toEqual([1, 1, 1, "a", "l", "u", "m", true, "d"]));\nit("lazy", async () => expect([await later(), typeof resolvePath(), typeof found(), gd(), lr(), lh(), (await load()).v, (await ctsF()).x]).toEqual(["u", "string", "string", true, "function", "h", 1, 1]));\nit("b", () => expect((globalThis as { loaded?: unknown[] }).loaded).toEqual([1, 1, "a", 1, 1, 1]));\n`,
    );

    for (const args of [[], ["--workers", "2"]]) {
      const { status, stdout } = spawnSync(
        process.execPath,
        [
          resolve(process.cwd(), "bin/unrift.mjs"),
          "--config",
          join(dir, "unrift.config.ts"),
          "--json",
          ...args,
        ],
        {
          encoding: "utf8",
          cwd: dir,
          env: { ...process.env, CI: "" },
          timeout: 20_000,
        },
      );

      expect([status, JSON.parse(stdout).passed]).toEqual([0, 3]);
    }
  });

  it("gives each test file its own copy of the matchers module, the one it imports", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/per-file");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    // Each counts the tests it ran before, and every run of a beforeEach.
    // A copy shared across files counts on, a second one from the test's
    // own import runs its beforeEach twice. One is CommonJS, which a query
    // in its URL doesn't load again.
    writeFileSync(
      join(dir, "setup.mjs"),
      `import { beforeEach } from "@unrift/core";\nimport { store } from "./store.ts";\nimport data from "./data.json" with { type: "json" };\nvoid data;\nexport const lazy = () => import("./enums.ts");\nstore.setup = true;\nconst { dyn } = await import("./dyn.ts");\ndyn.set = true;\nimport { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nreq("./req.cjs").set = true;\nreq("./cjs/state.js").state.set = true;\nlet n = 0;\nexport const count = () => n;\nbeforeEach(() => { n++; globalThis.runs = (globalThis.runs ?? 0) + 1; });\n`,
    );
    // What it imports is shared with the test too
    writeFileSync(
      join(dir, "store.ts"),
      `export const store: { setup?: boolean } = {};\n`,
    );
    // So is what it loads with an import() it waits for
    writeFileSync(
      join(dir, "dyn.ts"),
      `export const dyn: { set?: boolean } = {};\n`,
    );
    // And what it loads with a require() the import graph can't see
    writeFileSync(join(dir, "req.cjs"), `module.exports = {};\n`);
    // CommonJS whose names Node can't see, a bundled test still can. It's
    // CommonJS only by how Node loads it.
    mkdirSync(join(dir, "cjs"));
    writeFileSync(join(dir, "cjs/package.json"), `{ "type": "commonjs" }\n`);
    writeFileSync(
      join(dir, "cjs/state.js"),
      `const make = () => ({ state: {} });\nmodule.exports = make();\n`,
    );
    writeFileSync(
      join(dir, "each.cjs"),
      `const { beforeEach } = require("@unrift/core");\nlet n = 0;\nexports.count = () => n;\nbeforeEach(() => { n++; globalThis.runs = (globalThis.runs ?? 0) + 1; });\n`,
    );
    // A package, found from the config's folder
    mkdirSync(join(dir, "node_modules/pkg-matchers"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules/pkg-matchers/package.json"),
      `{ "name": "pkg-matchers", "type": "module", "exports": { "import": "./index.js" } }\n`,
    );
    writeFileSync(
      join(dir, "node_modules/pkg-matchers/index.js"),
      `globalThis.pkg = true;\n`,
    );
    // From the config's folder
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: ["./setup.mjs", "./each.cjs", "pkg-matchers"] };\n`,
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      `{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./*"] } } }\n`,
    );
    writeFileSync(join(dir, "other.mjs"), `export const value = 1;\n`);
    // Left in a bundle: JSON needs an attribute the bundle can't keep. What
    // only an import() reaches is shared, an enum compiles
    writeFileSync(join(dir, "data.json"), `{ "ok": true }\n`);
    writeFileSync(join(dir, "enums.ts"), `export enum Color { Red = "red" }\n`);

    const body = (setup: string, more = "") =>
      `import { it, expect, mock } from "@unrift/core";\nimport { count } from "${setup}";\nimport each from "../each.cjs";\nconst start = globalThis.runs ?? 0;\nit("1", () => expect([count(), each.count(), globalThis.runs - start]).toEqual([1, 1, 2]));\nit("2", () => expect([count(), each.count(), globalThis.runs - start]).toEqual([2, 2, 4]));\nimport { store } from "../store.ts";\nimport { dyn } from "../dyn.ts";\nimport req from "../req.cjs";\nit("store", () => expect([store.setup, dyn.set, req.set, globalThis.pkg]).toEqual([true, true, true, true]));\n${more}`;

    const bundled = `import { state } from "../cjs/state.js";\nit("cjs", () => expect(state.set).toBe(true));\n`;

    // Bundled, and loaded by Node
    writeFileSync(join(dir, "test/a.spec.ts"), body("../setup.mjs", bundled));
    writeFileSync(join(dir, "test/b.spec.mjs"), body("../setup.mjs"));
    // By a path alias, and with a mocked module
    writeFileSync(
      join(dir, "test/c.spec.ts"),
      body(
        "@/setup.mjs",
        `import { value } from "../other.mjs";\nimport data from "../data.json";\nimport { Color } from "../enums";\nmock.module("../other.mjs", () => ({ value: 2 }));\nmock.module("../store.ts", async (importActual) => ({ ...(await importActual()) }));\nit("mocked", () => expect([value, data.ok, Color.Red]).toEqual([2, true, "red"]));\n`,
      ),
    );

    const statuses = (...args: string[]) =>
      JSON.parse(
        spawnSync(
          process.execPath,
          [
            resolve(process.cwd(), "bin/unrift.mjs"),
            "--config",
            join(dir, "unrift.config.ts"),
            "--json",
            ...args,
          ],
          {
            encoding: "utf8",
            env: { ...process.env, CI: "" },
            timeout: 20_000,
          },
        ).stdout,
      ).results.map(
        (r: { description: string; status: string }) =>
          `${r.description.split("/").pop()}: ${r.status}`,
      );
    const expected = [
      "a.spec.ts › 1: pass",
      "a.spec.ts › 2: pass",
      "a.spec.ts › store: pass",
      "a.spec.ts › cjs: pass",
      "b.spec.mjs › 1: pass",
      "b.spec.mjs › 2: pass",
      "b.spec.mjs › store: pass",
      "c.spec.ts › 1: pass",
      "c.spec.ts › 2: pass",
      "c.spec.ts › store: pass",
      "c.spec.ts › mocked: pass",
    ];

    expect(statuses()).toEqual(expected);
    expect(statuses("--workers", "2")).toEqual(expected);

    // Again on a second run in the same process, like watch mode
    const twice = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { runEngine } from ${JSON.stringify(resolve(process.cwd(), "dist/esm/index.js"))};
for (let i = 0; i < 2; i++) {
  const { results } = await runEngine({ files: ["a.spec.ts", "b.spec.mjs", "c.spec.ts"].map((f) => ${JSON.stringify(join(dir, "test"))} + "/" + f), matchers: ${JSON.stringify([join(dir, "setup.mjs"), join(dir, "each.cjs"), join(dir, "node_modules/pkg-matchers/index.js")])} });
  console.log(results.filter((r) => r.status !== "pass").length);
}`,
      ],
      { encoding: "utf8", cwd: dir, timeout: 20_000 },
    );

    expect(twice.stdout.trim().split("\n")).toEqual(["0", "0"]);
  });

  it("compiles TypeScript Node loads again for what changed around it", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/compile-again");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, "base.json"), `{ "compilerOptions": {} }\n`);
    writeFileSync(join(dir, "tsconfig.json"), `{ "extends": "./base.json" }\n`);
    writeFileSync(join(dir, "kind.ts"), `export const name = "kind";\n`);
    // Unchanged itself, what it requires moves and its tsconfig's base changes
    writeFileSync(
      join(dir, "req.cts"),
      `exports.name = () => require("./kind").name;\nexports.strict = () => (function (this: unknown) { return this === undefined; })();\n`,
    );
    writeFileSync(
      join(dir, "test/a.spec.mjs"),
      `import { it } from "@unrift/core";\nimport req from "../req.cts";\nit("a", () => console.log(req.name(), req.strict()));\n`,
    );

    const twice = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { runEngine } from ${JSON.stringify(resolve(process.cwd(), "dist/esm/index.js"))};
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
const dir = ${JSON.stringify(dir)};
const run = async () => (await runEngine({ files: [dir + "/test/a.spec.mjs"] })).results.map((r) => r.status);
console.error(await run());
mkdirSync(dir + "/kind");
renameSync(dir + "/kind.ts", dir + "/kind/index.ts");
console.error(await run());
writeFileSync(dir + "/base.json", '{ "compilerOptions": { "alwaysStrict": true } }');
console.error(await run());`,
      ],
      { encoding: "utf8", cwd: dir, timeout: 20_000 },
    );

    expect(twice.stdout.match(/kind (true|false)/g)).toEqual([
      "kind false",
      "kind false",
      "kind true",
    ]);
  });

  it("runs the top level's beforeAll and afterAll around each file with a test to run", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/root-hooks");

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(
      join(dir, "setup.mjs"),
      `import { appendFileSync } from "node:fs";\nimport { beforeAll, afterAll, beforeEach, afterEach } from "@unrift/core";\nbeforeAll(() => { globalThis.__setup = true; });\nafterAll(() => { throw new Error("after all"); });\nafterAll(() => appendFileSync(${JSON.stringify(join(dir, "after.log"))}, "ran\\n"));\nbeforeEach(() => { globalThis.__each = (globalThis.__each ?? 0) + 1; });\nafterEach(() => { globalThis.__each = 0; });\n`,
    );
    writeFileSync(
      join(dir, "unrift.config.ts"),
      `export default { testDir: "test", matchers: [${JSON.stringify(join(dir, "setup.mjs"))}] };\n`,
    );

    for (const name of ["a", "b"]) {
      writeFileSync(
        join(dir, `test/${name}.spec.ts`),
        `import { it, expect } from "@unrift/core";\nit("${name}", () => expect([(globalThis as Record<string, unknown>).__setup, (globalThis as Record<string, unknown>).__each]).toEqual([true, 1]));\n`,
      );
    }

    // Nothing to run, no hooks: like Jest and Vitest
    writeFileSync(
      join(dir, "test/c.spec.ts"),
      `import { it } from "@unrift/core";\nit.skip("c", () => {});\n`,
    );

    const statuses = (...args: string[]) =>
      JSON.parse(
        spawnSync(
          process.execPath,
          [
            resolve(process.cwd(), "bin/unrift.mjs"),
            "--config",
            join(dir, "unrift.config.ts"),
            "--json",
            ...args,
          ],
          { encoding: "utf8", timeout: 20_000 },
        ).stdout,
      ).results.map(
        (r: { description: string; status: string }) =>
          `${r.description.split("/").pop()}: ${r.status}`,
      );

    // Again on a second run in the same process, like watch mode
    const twice = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { runEngine } from ${JSON.stringify(resolve(process.cwd(), "dist/esm/index.js"))};
for (let i = 0; i < 2; i++) {
  const { results } = await runEngine({ files: [${JSON.stringify(join(dir, "test/a.spec.ts"))}], matchers: [${JSON.stringify(join(dir, "setup.mjs"))}, ${JSON.stringify(join(dir, "setup.mjs"))}] });
  console.log(results.map((r) => r.description.split("/").pop() + ": " + r.status).join(", "));
}`,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );

    // Listed twice, its hooks still run once
    expect(twice.stdout.trim().split("\n")).toEqual([
      "a.spec.ts > [afterAll]: fail, a.spec.ts › a: pass",
      "a.spec.ts > [afterAll]: fail, a.spec.ts › a: pass",
    ]);

    // A matchers module that defines tests is an error on every run
    writeFileSync(
      join(dir, "tests.mjs"),
      `import { it } from "@unrift/core";\nit("in setup", () => {});\n`,
    );

    const tests = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { runEngine } from ${JSON.stringify(resolve(process.cwd(), "dist/esm/index.js"))};
for (let i = 0; i < 2; i++) {
  const { results } = await runEngine({ files: [${JSON.stringify(join(dir, "test/a.spec.ts"))}], matchers: [${JSON.stringify(join(dir, "tests.mjs"))}] });
  console.log(results.map((r) => r.description.split("/").pop() + ": " + r.status + (r.error?.message.includes("defined tests") ? " (defined tests)" : "")).join(", "));
}`,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );

    // The file fails, its tests don't run
    expect(tests.stdout.trim().split("\n")).toEqual([
      "a.spec.ts > [import]: fail (defined tests)",
      "a.spec.ts > [import]: fail (defined tests)",
    ]);

    // Around a and b, with workers or without. The afterAll after the one
    // that threw still runs.
    const ran = () =>
      readFileSync(join(dir, "after.log"), "utf8").split("\n").length - 1;
    const expected = [
      "a.spec.ts > [afterAll]: fail",
      "a.spec.ts › a: pass",
      "b.spec.ts > [afterAll]: fail",
      "b.spec.ts › b: pass",
      "c.spec.ts › c: skipped",
    ];

    expect(ran()).toBe(2);
    expect(statuses("--workers", "2")).toEqual(expected);
    expect(ran()).toBe(4);
    expect(statuses()).toEqual(expected);
    expect(ran()).toBe(6);

    // Nor when --grep leaves nothing to run
    expect(
      statuses("--workers", "2", "--grep", "nothing matches"),
    ).not.toContain("a.spec.ts > [afterAll]: fail");
    expect(statuses("--grep", "nothing matches")).not.toContain(
      "a.spec.ts > [afterAll]: fail",
    );
    expect(ran()).toBe(6);
  });

  it("prints each file's output together, in file order", () => {
    const res = spawnRun(["--workers", "2", "log"]);
    const lines = (text: string) =>
      text.split("\n").filter((line) => line.startsWith("log:"));

    // b ran while a waited, without buffering it'd be in between
    expect(lines(res.stdout)).toEqual([
      "log: a start",
      "log: a end",
      "log: b",
      "log: €€",
      "log: called",
    ]);
    expect(lines(res.stderr)).toEqual(["log: b error"]);
  });

  it("merges inline snapshots from a helper workers share", () => {
    const dir = resolve(process.cwd(), "test/workers/.work/inline");
    const helper = join(dir, "helper.ts");
    // Each file is a list of tests: [name, value, mode]. Mode "skip" skips
    // it, "throw" fails it after the check, "twice" checks at two spots,
    // "wait" only waits.
    const runWith = (files: string[][][], workers = files.length) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(dir, "test"), { recursive: true });
      writeFileSync(
        join(dir, "unrift.config.ts"),
        `export default { testDir: "test" };\n`,
      );
      writeFileSync(
        helper,
        `import { expect } from "@unrift/core";\nexport const check = (value: string) => expect(value).toMatchInlineSnapshot();\nexport const twice = (value: string) => { expect(value).toMatchInlineSnapshot(); expect(value).toMatchInlineSnapshot(); };\n`,
      );

      files.forEach((tests, i) => {
        const body = tests
          .map(([name, value, mode]) =>
            mode === "wait"
              ? `it("${name}", () => new Promise((r) => setTimeout(r, 500)));`
              : `it${mode === "skip" ? ".skip" : ""}("${name}", () => { ${mode?.includes("twice") ? "twice" : "check"}("${value}");${mode?.includes("throw") ? ' throw new Error("own");' : ""} });`,
          )
          .join("\n");

        writeFileSync(
          join(dir, `test/${i}.spec.ts`),
          `import { it } from "@unrift/core";\nimport { check, twice } from "../helper";\n${body}\n`,
        );
      });

      const res = spawnSync(
        process.execPath,
        [
          resolve(process.cwd(), "bin/unrift.mjs"),
          "--config",
          join(dir, "unrift.config.ts"),
          "--json",
          "--workers",
          String(workers),
        ],
        { encoding: "utf8", env: { ...process.env, CI: "" }, timeout: 20_000 },
      );
      const report = JSON.parse(res.stdout);

      return {
        failed: report.snapshots.failed,
        statuses: report.results.map(
          (r: {
            description: string;
            status: string;
            error?: { message: string };
          }) =>
            `${r.description.split(" › ").pop()}: ${r.status}${r.error?.message === "own" ? " (own)" : ""}`,
        ),
      };
    };

    // Written once, not skipped as changed by the other worker
    expect(runWith([[["a", "same"]], [["b", "same"]]]).failed).toBe(0);
    expect(readFileSync(helper, "utf8")).toContain(
      'toMatchInlineSnapshot(`"same"`)',
    );

    // Every test at the spot fails, the two with equal values too, but not
    // a skipped test that has the same name
    expect(
      runWith([
        [
          ["a", "one"],
          ["a", "one", "skip"],
        ],
        [["b", "one"]],
        [["c", "two"]],
      ]),
    ).toEqual({
      failed: 3,
      statuses: ["a: fail", "a: skipped", "b: fail", "c: fail"],
    });
    expect(readFileSync(helper, "utf8")).toContain("toMatchInlineSnapshot()");

    // Two files in one worker, while b keeps the other busy: only the later
    // test fails, like a run without workers
    expect(
      runWith([[["a", "one"]], [["b", "", "wait"]], [["c", "two"]]], 2),
    ).toEqual({
      failed: 1,
      statuses: ["a: pass", "b: pass", "c: fail"],
    });

    // A test that found another test's equal value already written fails
    // with them
    expect(
      runWith([
        [
          ["a1", "one"],
          ["a2", "one"],
        ],
        [["b", "two"]],
      ]).statuses,
    ).toEqual(["a1: fail", "a2: fail", "b: fail"]);

    // A worker that conflicts on its own fails the other worker's test too,
    // whichever finishes first
    expect(
      runWith([
        [["a", "one"]],
        [
          ["b", "one"],
          ["c", "two"],
        ],
      ]),
    ).toEqual({
      failed: 3,
      statuses: ["a: fail", "b: fail", "c: fail"],
    });

    // Counted per test and spot, and a test that failed on its own keeps
    // its error but is still counted
    expect(
      runWith([
        [["a", "one", "twice"]],
        [["b", "two", "twice"]],
        [["c", "two", "twice throw"]],
      ]),
    ).toEqual({
      failed: 6,
      statuses: ["a: fail", "b: fail", "c: fail (own)"],
    });
  });

  it("writes nothing to a file workers bundled in two versions", () => {
    const file = resolve(process.cwd(), "test/workers/.work/versions.ts");
    const original = "check(toMatchInlineSnapshot());\n";
    const edit = {
      // Between the parens
      start: 28,
      end: 28,
      value: '"x"',
      indent: "",
      kind: "new" as const,
    };

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, original);

    // The third matches the first again, that mustn't undo the mismatch
    const result = writeInlineSnapshots(
      [original, `// changed\n${original}`, original].map((source, thread) => ({
        thread,
        path: file,
        source,
        edits: [edit],
        missed: false,
      })),
    );

    expect(result.skipped).toEqual([file]);
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("sends only what changed since a worker's last take", () => {
    const file = resolve(process.cwd(), "test/workers/.work/takes.ts");
    const line = "check(toMatchInlineSnapshot());\n";
    // Between the parens, on each line
    const spots = [28, line.length + 28];
    const commit = (spot: number, test: string) =>
      commitInlineEdits(
        new Map([
          [
            file,
            new Map([
              [
                spot,
                {
                  start: spot,
                  end: spot,
                  value: '"x"',
                  indent: "",
                  kind: "new",
                },
              ],
            ]),
          ],
        ]),
        test,
      );

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, line + line);
    resetInlineSnapshots();

    commit(spots[0], "t1");
    const first = takeInlineEdits();

    commit(spots[1], "t2");
    const second = takeInlineEdits();

    commit(spots[0], "t3");
    const third = takeInlineEdits();

    // The source once, then the spot that changed with the tests added since
    const sent = (take: typeof first) =>
      take.map((t) => [
        t.source !== undefined,
        t.edits.map((e) => [e.start, e.tests]),
      ]);

    expect([first, second, third, takeInlineEdits()].map(sent)).toEqual([
      [[true, [[spots[0], ["t1"]]]]],
      [[false, [[spots[1], ["t2"]]]]],
      [[false, [[spots[0], ["t3"]]]]],
      [],
    ]);

    // Added up: another thread's value at the first spot fails every test
    // that ran it, the second spot is written
    const other = {
      thread: -1,
      path: file,
      source: line + line,
      edits: [
        {
          start: spots[0],
          end: spots[0],
          value: '"y"',
          indent: "",
          kind: "new" as const,
          tests: ["o"],
        },
      ],
      missed: false,
    };
    const result = writeInlineSnapshots([...first, ...second, ...third, other]);

    expect(result.conflicts.map((c) => c.test).sort()).toEqual([
      "o",
      "t1",
      "t3",
    ]);
    expect(readFileSync(file, "utf8")).toBe(
      line + 'check(toMatchInlineSnapshot(`"x"`));\n',
    );
  });

  it("starts workers with the process's Node flags", () => {
    const files = ["order-a", "order-b"].map((name) =>
      resolve(process.cwd(), `test/workers/fixture/${name}.spec.ts`),
    );
    const code = `import { runEngine } from ${JSON.stringify(resolve(process.cwd(), "dist/esm/index.js"))};
const { results } = await runEngine({ files: ${JSON.stringify(files)}, workers: 2 });
console.log(results.map((r) => r.status).join(","));`;

    // Both ways of passing it, and with a flag a worker only takes from the
    // process
    for (const flag of [
      ["--input-type=module"],
      ["--input-type", "module"],
      ["--input-type=module", "--max-old-space-size=4096"],
    ]) {
      const res = spawnSync(process.execPath, [...flag, "-e", code], {
        encoding: "utf8",
        timeout: 20_000,
      });

      expect(res.stdout.trim()).toBe("pass,pass");
    }

    // And alone, from the CLI
    const cli = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=4096",
        resolve(process.cwd(), "bin/unrift.mjs"),
        "--config",
        resolve(process.cwd(), "test/workers/unrift.config.ts"),
        "--json",
        "--workers",
        "2",
        "order-a|order-b",
      ],
      { encoding: "utf8", timeout: 20_000 },
    );

    expect(JSON.parse(cli.stdout).results.map((r: Result) => r.status)).toEqual(
      ["pass", "pass"],
    );
  });

  it("keeps a spot every test hits cheap", () => {
    const file = resolve(process.cwd(), "test/workers/.work/hot.ts");
    const edit = {
      start: 28,
      end: 28,
      value: '"x"',
      indent: "",
      kind: "same" as const,
    };

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "check(toMatchInlineSnapshot());\n");
    resetInlineSnapshots();

    // Copying the test ids on every commit took seconds here
    const start = performance.now();

    for (let i = 0; i < 50_000; i++) {
      commitInlineEdits(new Map([[file, new Map([[28, edit]])]]), `t${i}`);
      if (i % 100 === 0) takeInlineEdits();
    }

    expect(performance.now() - start).toBeLessThan(500);
  });

  it("applies .only per file", () => {
    const expected = [
      "only: pass",
      "skipped by only: skipped",
      "runs in a file without only: pass",
    ];

    expect(run(["only"]).statuses).toEqual(expected);
    expect(run(["--workers", "2", "only"]).statuses).toEqual(expected);
  });
});
