# Changelog

Versions are `@unrift/core` / `unrift`.

## Unreleased

- Watch mode reruns for a save made during the first run or while the watchers start, it looks at the files again once they're up. Before, that save was missed
- Watch mode doesn't rerun for an event for a file that didn't change since the last run started, like Jest. macOS can report a write from before watching started late, or one save twice
- Breaking: in the test dir, watch mode reruns for a test file, a snapshot, a file the last run used, a new code file like Jest, or one that was there when a run started, a fixture a test reads say. A new data file doesn't rerun until a run uses it. A file a test makes and removes never reruns, before a late macOS event for one could, and a delete reported twice could be missed
- Watch mode doesn't rerun for what an editor or the OS writes in the test dir, like Vim's swap files or `.DS_Store`
- Watch mode tells unrift's own writes in a test dir that's a link, an inline snapshot didn't rerun once more
- Watch mode tells your edit to a file unrift wrote, like a `.snap`, by its content too. On a file system that keeps times to the second, a same-size edit right after the write looked like unrift's own and didn't rerun
- A TypeScript file of the project Node loads, like one a `matchers` module imports, is compiled with esbuild like a bundle and like Vitest, not left to Node's type stripping. An `enum`, a `namespace`, a decorator or an import only used as a type works. Coverage maps it back to its lines. An import, or a `require()`, without an extension, or with `.js` for a `.ts` file, finds it from one
- An error's stack points at the TypeScript line, a bundled test's too, not the bundle in a temp folder
- With workers, output written while a file runs is that file's, like Vitest with `isolate: false`. Before, it went to the file whose code started the work, so a pooled connection an earlier file opened printed with that file and a note that it was late
- The CLI takes `--flag=value` and combined short flags like `-bu`. Before, `--workers=2` or `--config=x` was read as the file pattern. A flag it doesn't know is an error, not the pattern, and `--timeout` and `--workers` must be whole numbers
- In a bundled test, like a `.ts` one, each file gets its own `__dirname`, `__filename`, `import.meta` and `require`, and a relative `import.meta.resolve()` resolves from the file. Before, they all pointed at the bundle in a temp folder, so `require("./x")`, `join(__dirname, ...)` and `new URL("./x", import.meta.url)` looked in the wrong place. Same for the config file
- `mock.doMock` of a file of your own in a TypeScript test throws and says to use `mock.module`. Before, the `import()` after it quietly got the real file

## 0.11.2 / 0.12.2 - 2026-11-26

- Types work with `moduleResolution` `node16` and `nodenext`. The `.d.ts` files imported each other without `.js`, so TypeScript errored or, with `skipLibCheck`, found no types

## 0.11.1 / 0.12.1 - 2026-11-26

- The CommonJS entry is a plain `require()` of the ESM build, no `node:module` or `Proxy`. Socket flagged the old one as debug access
- A `.snap` file is parsed, not run with `node:vm`, which is no sandbox. A `.snap` in a pull request could run code. Anything but `` exports[`key`] = `value`; `` entries and comments fails as unreadable

## 0.11.0 / 0.12.0 - 2026-11-23

- `--workers <n>` and the `workers` option run test files in worker threads. Each worker takes the next file when it's done, results are reported in file order. `--bail` stops the other workers too. A worker still running a second after its last file, from a timer or socket a test left, is stopped with a note
- With workers, each file's stdout and stderr is printed once the file is done, in file order, so output from two files doesn't mix. Output a file writes after it was printed, from a timer, goes out as it's written, after a note on stderr that says which file it's from
- Breaking: `.only` skips the other tests in its own file, not other files, like Jest and Vitest
- Breaking: a `matchers` module is loaded for each test file, like a setup file in Jest and Vitest. The `beforeAll` and `afterAll` it adds at the top level run around each file that has a test to run. A test file that imports it gets the same copy, so its hooks run once. The project files it imports are the same ones a test file gets, bundled or not A `matchers` module that defines tests fails each file
- A relative `matchers` path, or a package name, is resolved from the config's folder
- A test, hook or file left waiting with nothing keeping Node going fails after `timeoutMs`, or 5s, and the run goes on. Before, the run could exit 0 with nothing printed, or hang with workers
- A test that stalls in its `afterEach` fails, like one that throws there, and `-u` keeps its snapshots
- Only the results decide the exit code, a test that sets `process.exitCode` doesn't
- Watch mode reruns for a file deleted, renamed or moved in during a run, not for one a test makes and removes
- `--bail` stops on a failing `beforeAll`, `afterAll` or import too
- A file's own failures, like `[import]`, print under its name, and the failures list says which file each one is in
- Breaking: `useFakeTimers()` leaves `queueMicrotask` and `process.nextTick` real unless they're in `toFake`, like Vitest. Faked, reading a stream like a `fetch` body never finished. Fake timers a test leaves on end with its file
- Breaking: a suite's `beforeAll` and `afterAll` don't run when none of its tests do, like Jest and Vitest
- A file's tests run right after it loads, before the next file is imported
- Bundles are written to a temp file and renamed, so a run never imports a half-written one
- Watch mode prints that it's watching once its watchers are set up, a save right after the message isn't missed
- Watch mode loads `.js` files a test imports and `matchers` modules again on each rerun, an edit no longer runs the old code or writes an inline snapshot into the wrong call. A `matchers` module is watched
- Watch mode watches the files Node loads for a test outside the test dir too: a `.js` test's imports, an `import()` and a `require()`. Before, only what a bundle read was watched
- Watch mode reruns for a `.snap` deleted by hand after `-u` removed it once and it was put back

## 0.10.0 / 0.11.0 - 2026-11-21

- Breaking: Unrift needs Node 22.23.5+, 24.22.3+ or 26.13.1+, the November 2026 security releases. Older patches have known high-severity CVEs
- `mock.doMock` uses `module.registerHooks()`, Node 26 no longer warns that `module.register()` is deprecated
- Removed the `LoaderMessage` type export

## 0.9.0 / 0.10.0 - 2026-11-18

- `mock.module(spec, factory)` replaces a module for the test file, static imports and relative paths too. Calls at the top of the file run before its imports, the factory gets `importActual`
- `mock.unmock` returns a promise, await it after `mock.module`

## 0.8.1 / 0.9.1 - 2026-11-17

- Watch mode reruns when a file the tests or config import changes, not only files in the test dir

## 0.8.0 / 0.9.0 - 2026-11-16

- Coverage: `--coverage` reports lines, functions and branches of the files the tests loaded, TypeScript mapped back to its source
- `coverage` config: `include`, `exclude`, `reporter` (`text`, `lcov`, `json`), `reportsDirectory`, `thresholds`
- `--coverage-reporter <name>`, turns coverage on too
- A threshold that isn't met fails the run
- `runEngine` takes `coverage` and returns `coverage` with per-file data and a summary, `--json` gets a `coverage` block
- Fix: in watch mode (or a second `runEngine` call) an edit to a file a test or the config imports was ignored until the test or config file itself changed

## 0.7.0 / 0.8.0 - 2026-11-15

- Breaking: Node 18 and 20 are no longer supported, Unrift needs Node 22.12+. Both are end-of-life and Node 20 didn't get the October and November 2026 security fixes. 22.12 is also the first 22.x that can `require()` an ES module, so CommonJS test files work

## 0.6.0 / 0.7.0 - 2026-11-15

- Snapshot testing: `toMatchSnapshot(hint?)` and `toMatchInlineSnapshot(snapshot?)`
- Snapshot files live in `__snapshots__/<file>.snap` next to the test file, same keys and layout as Jest
- `-u, --update-snapshots` overwrites mismatches and removes obsolete snapshots. In watch mode it only applies to the first run
- On CI (`CI` env var set) new snapshots aren't written and the test fails instead
- Obsolete snapshots fail the run until removed with `-u`, the report lists each one by file and key
- Snapshots of tests that didn't run (skipped, `--grep`, `.only`, failed, bailed) aren't obsolete
- A snapshot file that can't be read or written fails the run
- Own serializer in Jest's format, no `pretty-format` dependency
- `runEngine` takes `updateSnapshots` and returns a `snapshots` summary, `--json` gets a `snapshots` block
- `SnapshotSummary` and `SnapshotUpdateMode` types exported
- Fix: test bundles are written to the real path of the cache dir, source map paths didn't resolve on macOS
- Fix: `--watch` crashed after the first run with `ERR_MODULE_NOT_FOUND`
- Fix: in watch mode (or a second `runEngine` call) test files that didn't change ran no tests, ESM and CommonJS
- Fix: tests registered before a file's import error ran anyway, now they're skipped
- Watch mode reruns when you edit or delete a `.snap`, but not on the run's own snapshot writes, and picks up folders created after it started
- Not supported yet: property matchers, `.not` with either snapshot matcher

## 0.5.1 / 0.6.1 - 2026-11-15

- `await expect(promise).rejects.toThrow(...)` works with a string, regex, error class or object, it used to throw "expects a function"
- `.resolves` / `.rejects` also take a function that returns a promise
- Under `.resolves` / `.rejects`, `toThrow` only counts an Error, same as Jest
- Failure messages talk about the promise instead of "function", and values that can't be stringified don't crash the matcher
- Custom matchers get `this.promise` (`""`, `"resolves"` or `"rejects"`)
- `toThrow({ message: /re/g })` isn't stateful anymore
- Breaking: `expect(42).resolves.toBe(42)` used to pass, now it throws like Jest

## 0.5.0 / 0.6.0 - 2026-11-15

- Matchers: `toBeCloseTo(expected, precision?)` and `toContainEqual(expected)`
- `-g, --grep <pattern>` runs tests by name, works with `.only`, `--bail` and `--watch`
- Test retries: `it(name, fn, { retries: 3 })` or `retries` in the config. Timeouts aren't retried
- Output shows how many attempts a test took, `--json` gets an `attempts` field

## 0.4.0 / 0.5.0 - 2026-07-12

- Built-in mocking suite: spies, `mock.fn`, `mock.spyOn`, class and object auto-mocking, stubs and global mocks
- `mock.fetch` request mocking
- Fake timers and `Date`
- In-memory `mock.fs`
- Module mocking Tier A: `mock.doMock` for dynamic imports of external specifiers

## 0.3.0 / 0.4.0, 0.4.1 - 2026-04-03

- `-w, --watch` re-runs tests on file changes
- Matchers: `toBeGreaterThanOrEqual`, `toBeLessThanOrEqual`, `toBeNaN`, `toBeFinite`, `toMatchObject`, `toHaveProperty`
- `includes` / `excludes` config options
- Packages are versioned and published separately
- `unrift` README

## 0.2.1 / 0.3.1, 0.3.2 - 2026-04-01

- Documentation site and README
- `RunEngineResult` type exported from `unrift`

## 0.2.0 / 0.2.0, 0.3.0 - 2026-03-24

- `unrift` package, re-exports `@unrift/core` with the CLI
- Publish workflow

## 0.1.0 - Initial Release

- Test registration: `describe`, `it`/`test` with `.only`, `.skip`, `.todo`
- Hooks: `beforeAll`, `afterAll`, `beforeEach`, `afterEach` with proper inheritance
- Matchers: `toBe`, `toEqual`, `toStrictEqual`, `toMatch`, `toThrow`, `toContain`, `toHaveLength`, `toBeGreaterThan`, `toBeLessThan`, `toBeInstanceOf`, `toBeDefined`, `toBeUndefined`, `toBeTruthy`, `toBeFalsy`, `toBeNull`
- Async assertions: `expect.resolves` / `expect.rejects`
- Custom matchers via `expect.extend()`
- CLI with pattern filter, `--bail`, `--timeout`, `--json`, `--config`, `--list`, `--version`
- Configuration via `unrift.config.ts` with `defineConfig()`
- ESM + CJS dual-package support
- esbuild-based TypeScript transform with SHA256 content-hash caching
- Structural diff output for failed assertions
- Bail mode: stop on first failure
- Node.js 18+ support
