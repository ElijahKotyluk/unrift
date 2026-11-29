/**
 * Entry point of a worker thread, see workers.ts. Runs the files the main
 * thread sends, one at a time, then finishes the run when told to.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { parentPort, workerData } from "node:worker_threads";

import { registerModuleLoader } from "./mock/register-loader.js";
import { startRun, type EngineOptions } from "./run.js";
import { bundledFiles } from "./utils/transform.js";
import {
  copyError,
  copyFileRun,
  type FromWorker,
  type ToWorker,
} from "./workers.js";

// Before any test can fake or replace them
const microtask = globalThis.queueMicrotask;
const immediate = globalThis.setImmediate;
const exit = process.exit.bind(process);

// Hooks added in the main thread don't reach this one
registerModuleLoader();

const port = parentPort!;
const post = (message: FromWorker) => port.postMessage(message);

// A test stopping the worker says so: exit code 0 after its last file would
// look like it finished. Sent before it stops, it arrives before the exit.
process.exit = ((code?: number | string | null) => {
  post({ type: "exit", code: String(code ?? process.exitCode ?? 0) });

  return exit(code);
}) as typeof process.exit;

const { options, bailed } = workerData as {
  options: EngineOptions;
  bailed: Int32Array;
};

// Shared by all workers, a bail in any of them stops the rest
const state = {
  get bailed() {
    return Atomics.load(bailed, 0) === 1;
  },
  set bailed(value: boolean) {
    Atomics.store(bailed, 0, value ? 1 : 0);
  },
};

const run = await startRun(options, state);

// What a file writes goes to the main thread as it's written, which prints
// it in file order. Sent right away, it isn't lost if the test exits the
// worker. While a file runs, every write is its own, like Vitest with
// isolate off: a package keeps what an earlier file made, like a pooled
// connection, and its callbacks run for the file using it now. Between
// files, a write goes to the file whose code made it, by async context, or
// the one that ran last, and prints with a note. Writes before the first
// file go out as they happen.
const file = new AsyncLocalStorage<number>();
let current: number | null = null;
let running: number | null = null;

for (const stream of ["stdout", "stderr"] as const) {
  const target = process[stream];
  const write = target.write.bind(target) as (...args: unknown[]) => boolean;

  target.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const index = running ?? file.getStore() ?? current;

    if (index === null) return write(chunk, ...rest);

    const encoding = typeof rest[0] === "string" ? rest[0] : "utf8";

    // Bytes, a character split across two writes decodes in the main thread
    const bytes =
      typeof chunk === "string"
        ? Buffer.from(chunk, encoding as BufferEncoding)
        : Buffer.from(chunk);

    post({ type: "output", index, stream, bytes });

    // The callback, if any, comes last
    const done = rest.find((arg) => typeof arg === "function");

    if (done) microtask(done as () => void);

    return true;
  }) as typeof target.write;
}

// One file at a time, in the order they came
let queue = Promise.resolve();

port.on("message", (message: ToWorker) => {
  queue = queue
    .then(async () => {
      if (message.type === "file") {
        // So a file waiting on what can never settle is noticed (settles in
        // run.ts), the port would keep the thread waiting forever
        port.unref();
        current = message.index;
        running = message.index;
        post({ type: "started", index: message.index });

        const result = await file
          .run(message.index, () => run.runFile(message.file))
          .finally(() => {
            running = null;
          });
        // Its snapshots go with it, a crash later can't lose them
        const part = run.take();

        // Waits for the next file
        port.ref();

        // Until the next file starts, output with no file of its own goes to this one
        post({
          type: "file",
          index: message.index,
          run: copyFileRun(result),
          part,
        });
      } else {
        const end = await run.finish();

        // The worker's exit code is for errors after its last file, one a
        // test set doesn't decide the run's
        process.exitCode = undefined;

        // An error thrown right after, like from a setImmediate the afterAll
        // left, stops the worker before it ends: it's still part of the run
        await new Promise((resolve) => immediate(resolve));

        post({
          type: "end",
          end: { ...end, root: copyFileRun(end.root) },
          bundled: bundledFiles(),
        });

        // Nothing more comes, it exits once what the tests left is done
        port.unref();
      }
    })
    .catch((error: unknown) => {
      // Running a file or sending what it left failed, like a value that
      // can't be copied. Every later message would wait on this one, say why
      // and stop instead of hanging.
      post({ type: "crash", error: copyError(error) });
      exit(1);
    });
});

post({ type: "ready" });
