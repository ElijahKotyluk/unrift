import {
  build,
  buildSync,
  transformSync,
  type Metafile,
  type Plugin,
} from "esbuild";
import { threadId } from "node:worker_threads";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  lstatSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import os from "node:os";
import {
  join,
  basename,
  extname,
  isAbsolute,
  resolve,
  dirname,
  sep,
} from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { moduleFormat, writtenAsModule } from "./moduleFormat.js";
import { tsSpecifiers } from "./tsSpecifiers.js";
import {
  moduleMockCalls,
  moduleMockPlugin,
  PRELUDE,
} from "./moduleMockPlugin.js";

const injectedFilename = fileURLToPath(import.meta.url);
const injectedDirname = dirname(injectedFilename);

function resolveInjectedGlobals() {
  return resolve(injectedDirname, "../injected/globals.js");
}

function ensureDir(dir: string) {
  mkdirSync(dir, { recursive: true });
}

function hashString(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function isTsLike(file: string): boolean {
  return (
    file.endsWith(".ts") ||
    file.endsWith(".tsx") ||
    file.endsWith(".mts") ||
    file.endsWith(".cts")
  );
}

// Find the nearest package.json upward from a file’s folder
function findProjectRoot(startDir: string): string {
  let dir = resolve(startDir);

  while (true) {
    if (existsSync(join(dir, "package.json"))) return dir;

    const parent = resolve(dir, "..");

    if (parent === dir) return resolve(startDir);

    dir = parent;
  }
}

function readPackageName(projectRoot: string): string | null {
  try {
    const raw = readFileSync(join(projectRoot, "package.json"), "utf8");
    const json = JSON.parse(raw) as { name?: unknown };

    return typeof json.name === "string" ? json.name : null;
  } catch {
    return null;
  }
}

function tryProjectCacheRoot(projectRoot: string): string | null {
  const nodeModulesCache = projectNodeModulesCacheRoot(projectRoot);

  try {
    ensureDir(nodeModulesCache);

    return nodeModulesCache;
  } catch {
    return null;
  }
}

function getTmpCacheRoot(projectRoot: string): string {
  const projectKey = hashString(resolve(projectRoot));
  const tmpCache = join(os.tmpdir(), "unrift", projectKey);

  ensureDir(tmpCache);

  return tmpCache;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);

    return true;
  } catch {
    return false;
  }
}

// True if child is inside parent (after resolving symlinks when possible).
export function isSubpath(child: string, parent: string): boolean {
  const parentReal = safeRealpath(parent);
  const childReal = safeRealpath(child);
  const p = parentReal.endsWith(sep) ? parentReal : parentReal + sep;

  return childReal === parentReal || childReal.startsWith(p);
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Whether `path` is in a cache unrift builds into, not the user's. */
export function inBuildCache(path: string): boolean {
  if (path.split(sep).includes("node_modules")) return true;

  const tmp = join(os.tmpdir(), "unrift");

  return isSubpath(path, tmp);
}

function projectNodeModulesCacheRoot(projectRoot: string) {
  return join(projectRoot, "node_modules", ".unrift", "cache");
}

function tempCacheRootForProject(projectRoot: string) {
  const projectKey = hashString(resolve(projectRoot));

  return join(os.tmpdir(), "unrift", projectKey);
}

function rmDirIfExists(dir: string): boolean {
  try {
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });

    return true;
  } catch {
    // Don’t fail test runs because cleanup failed
    return false;
  }
}

export function cleanUnriftCaches(projectRoot: string): {
  projectCacheDir: string;
  tempCacheDir: string;
  projectCacheDeleted: boolean;
  tempCacheDeleted: boolean;
} {
  const projectCacheDir = projectNodeModulesCacheRoot(projectRoot);
  const tempCacheDir = tempCacheRootForProject(projectRoot);

  const projectCacheDeleted = rmDirIfExists(projectCacheDir);
  const tempCacheDeleted = rmDirIfExists(tempCacheDir);

  // Clear in-memory cache
  cache.clear();

  return {
    projectCacheDir,
    tempCacheDir,
    projectCacheDeleted,
    tempCacheDeleted,
  };
}

type Mode = "bundle-config" | "bundle-test";
type CacheKey = string;

type CacheEntry = {
  outUrl: string;
  // Every file esbuild read for the bundle and its hash. The test file
  // alone isn't enough: an edit to a file it imports has to rebuild too.
  inputs: Array<{ path: string; hash: string }>;
};

const cache = new Map<CacheKey, CacheEntry>();

// Files a failed build's errors point at. Watch mode watches them too, so
// fixing a broken import reruns even if the bundle never built.
const failedInputs = new Map<CacheKey, string[]>();

// The run each entry was last used in. Watch mode only watches what the
// latest run used, an entry for a deleted test stays in the cache unused.
let generation = 0;
const usedIn = new Map<CacheKey, number>();

// What worker threads bundled this run, they keep their own cache
let fromWorkers = { files: new Set<string>(), failed: false };

/** Starts a new run for `bundledFiles`. */
export function startBundleRun(): void {
  generation++;
  fromWorkers = { files: new Set(), failed: false };
}

/** Adds a worker's `bundledFiles()` to this thread's. */
export function addBundledFiles(worker: {
  files: string[];
  failed: boolean;
}): void {
  for (const file of worker.files) fromWorkers.files.add(file);
  if (worker.failed) fromWorkers.failed = true;
}

function hashFile(path: string): string | null {
  try {
    return hashString(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function inputsUnchanged(entry: CacheEntry): boolean {
  return entry.inputs.every(({ path, hash }) => hashFile(path) === hash);
}

/**
 * Every file read for a bundle this run: test files, the config and what
 * they import. `failed` is true when a build failed, its imports are unknown.
 */
export function bundledFiles(): { files: string[]; failed: boolean } {
  const files = new Set(fromWorkers.files);
  let failed = fromWorkers.failed;

  for (const [key, run] of usedIn) {
    if (run !== generation) continue;

    // A bundle that broke keeps what it read the last time it built
    for (const { path } of cache.get(key)?.inputs ?? []) files.add(path);

    const broken = failedInputs.get(key);

    if (broken) {
      failed = true;
      for (const path of broken) files.add(path);
    }
  }

  return { files: [...files], failed };
}

function cacheDirForMode(cacheRoot: string, mode: Mode) {
  return join(cacheRoot, mode === "bundle-config" ? "config" : "tests");
}

function cacheOutPath(
  cacheDir: string,
  filePath: string,
  h: string,
  coverage: boolean,
): string {
  const base = basename(filePath, extname(filePath));
  const pathHash = hashString(resolve(filePath));
  return join(
    cacheDir,
    `${base}.${pathHash}.${h}${coverage ? ".cov" : ""}.mjs`,
  );
}

/**
 * Create <cacheRoot>/node_modules/@unrift/core -> <projectRoot>
 * so cached bundles can resolve @unrift/core when self-hosting.
 */
function ensureSelfLink(cacheRoot: string, projectRoot: string) {
  // HARD SAFETY: never allow a self-link inside a cacheRoot that lives in the project
  if (isSubpath(cacheRoot, projectRoot)) {
    throw new Error(
      `Unrift internal: refusing to create self-host link because cacheRoot is inside projectRoot.\n` +
        `cacheRoot: ${cacheRoot}\nprojectRoot: ${projectRoot}\n` +
        `This would create a recursive directory cycle. Use temp cache for self-hosting.`,
    );
  }

  const nodeModules = join(cacheRoot, "node_modules");
  const scopeDir = join(nodeModules, "@unrift");
  const linkPath = join(scopeDir, "core");

  ensureDir(scopeDir);

  if (pathExists(linkPath)) return;

  const type =
    process.platform === "win32" ? ("junction" as const) : ("dir" as const);

  try {
    symlinkSync(projectRoot, linkPath, type);
  } catch (err) {
    // Another worker made it first
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

function pickCacheRoot(projectRoot: string, selfHost: boolean): string {
  const fromEnv = process.env.UNRIFT_CACHE_DIR;

  if (fromEnv) {
    const envPath = resolve(fromEnv);

    // If self-hosting and env points inside project, ignore it to prevent cycles.
    if (selfHost && isSubpath(envPath, projectRoot)) {
      return getTmpCacheRoot(projectRoot);
    }

    return envPath;
  }

  // Normal users: prefer project-local cache
  const projectCache = tryProjectCacheRoot(projectRoot);

  // Self-host: need to avoid project-local cache if we need the self-link bridge
  if (selfHost) {
    return getTmpCacheRoot(projectRoot);
  }

  if (projectCache) return projectCache;
  return getTmpCacheRoot(projectRoot);
}

export type TransformOptions = {
  /** Keep code no test uses, so it shows up as uncovered. */
  coverage?: boolean;
  /**
   * The matchers modules and the project files they import. Left out of the
   * bundle: a test that imports one gets the copy that ran for its file
   * (see module-loader.ts).
   */
  shared?: string[];
  /** The shared files Node loads as CommonJS. */
  sharedCommonJs?: string[];
  /**
   * Shared files only an import() reaches, with all each reaches. Bundled
   * for a test that mocks one of those, so its mocks apply, whatever ran
   * before it.
   */
  lazy?: Array<[string, string[]]>;
};

/**
 * Graphs built apart, as one: a file one shares by its own imports is
 * shared that way, whatever another reaches it by.
 */
function merged(graphs: ImportGraph[]): ImportGraph {
  const lazy = new Map(graphs.flatMap((g) => g.lazy));
  const statics = new Set(
    graphs.flatMap((g) =>
      g.files.filter((f) => !g.lazy.some(([l]) => l === f)),
    ),
  );

  return {
    files: [...new Set(graphs.flatMap((g) => g.files))],
    lazy: [...lazy].filter(([f]) => !statics.has(f)),
  };
}

/** The package a file is in, by its nearest package.json with a name. */
function packageOf(file: string): { name: string; dir: string } | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    try {
      const name = JSON.parse(
        readFileSync(join(dir, "package.json"), "utf8"),
      ).name;

      if (typeof name === "string") return { name, dir };
    } catch {
      // None here
    }

    if (dirname(dir) === dir) return undefined;
  }
}

/** unrift by any name it's imported by: unrift, @unrift/core and the rest. */
function isUnrift(name: string): boolean {
  return name === "unrift" || name.startsWith("@unrift/");
}

/** The package a bare specifier names: "pkg/sub" and "@scope/pkg/sub". */
function packageNamed(spec: string): string {
  const parts = spec.split("/");

  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** What importGraph() finds. */
export type ImportGraph = {
  files: string[];
  /** Each file only an import() reaches, with all it reaches */
  lazy: Array<[string, string[]]>;
};

// Code Node loads itself. A JSON import needs an attribute a bundle can't
// keep, it stays in the bundle.
const CODE = /\.(m|c)?(j|t)s$/;

export function isSharedCode(path: string): boolean {
  return CODE.test(path);
}

/**
 * The project files Node loads when it imports this module: itself and what
 * it imports, packages and unrift left out. One Node loads, a test gets it
 * too, like Vitest's setup files. What an `import()` reaches too, when Node
 * can load all of it: it may need the bundle, a tsconfig path or .tsx say,
 * and may never run. Empty if it doesn't build, importing it says why.
 */
export async function importGraph(
  entries: string[],
  matchers: string[] = [],
): Promise<ImportGraph> {
  if (entries.length === 0) return { files: [], lazy: [] };

  const projectRoot = findProjectRoot(dirname(entries[0]));
  // One that imports a matchers module back would keep the first test
  // file's copy of it, bundled it gets each file's
  const own = new Set([...entries, ...matchers].map((f) => safeRealpath(f)));
  // A package a matchers module is in, imported by its name: any of it
  // counts, it may lead to the module. Not from inside it, that's the
  // package naming itself.
  const ownPackages = new Map(
    matchers.flatMap((f) => {
      const found = packageOf(safeRealpath(f));

      return found ? [[found.name, found.dir] as [string, string]] : [];
    }),
  );
  const reachesOwnPackage = (target: string, names: Set<string>) => {
    const at = safeRealpath(resolve(projectRoot, target));

    return [...names].some((spec) => {
      const dir = ownPackages.get(packageNamed(spec));

      return dir !== undefined && !at.startsWith(dir + sep);
    });
  };

  try {
    // All of them in one: what one imports, another's import() gets shared
    const result = await build({
      entryPoints: entries,
      outdir: join(projectRoot, ".unrift-graph"),
      // setup.ts and setup.mjs, say: only the graph is read, not the files
      entryNames: "[dir]/[name]-[hash]",
      write: false,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      packages: "external",
      external: ["@unrift/*", "@unrift/core", "@unrift/core/*"],
      absWorkingDir: projectRoot,
      metafile: true,
      logLevel: "silent",
    });

    const inputs = result.metafile.inputs;
    const entryReals = new Set(entries.map((f) => safeRealpath(f)));
    const starts = Object.keys(inputs).filter((input) =>
      entryReals.has(safeRealpath(resolve(projectRoot, input))),
    );
    const reach = (from: string, seen: Set<string>, lazy: string[]) => {
      if (seen.has(from) || !inputs[from]) return;
      seen.add(from);

      for (const edge of inputs[from].imports) {
        if (edge.external) continue;
        if (edge.kind === "dynamic-import") lazy.push(edge.path);
        else if (
          edge.kind === "import-statement" ||
          edge.kind === "require-call"
        ) {
          reach(edge.path, seen, lazy);
        }
      }
    };
    const seen = new Set<string>();
    const lazy: string[] = [];

    for (const start of starts) reach(start, seen, lazy);

    // What an import() target reaches, its own import() targets too: Node
    // runs those unbundled once it's shared
    const closure = (
      from: string,
      found: Set<string>,
      named: Set<string> = new Set(),
    ) => {
      if (found.has(from) || !inputs[from]) return;
      found.add(from);

      for (const edge of inputs[from].imports) {
        if (
          edge.kind !== "import-statement" &&
          edge.kind !== "require-call" &&
          edge.kind !== "dynamic-import"
        ) {
          continue;
        }

        if (edge.external) named.add(edge.path);
        else closure(edge.path, found, named);
      }
    };

    const reaches = new Map<string, string[]>();
    // Shared through the hook's own imports: a mock doesn't get past them
    const statics = new Set(seen);
    // Once a call, targets share most of a graph
    const formats = new Map<string, "module" | "commonjs">();
    const formatOf = (path: string) => {
      let found = formats.get(path);

      if (!found) {
        found = moduleFormat(path);
        formats.set(path, found);
      }

      return found;
    };
    // Its imports first, for all of a target: they're cheap, its text isn't
    const loads = new Map<string, boolean>();
    const imports = new Map<string, boolean>();
    const memo =
      (seenAs: Map<string, boolean>, importsOnly: boolean) =>
      (input: string) => {
        let found = seenAs.get(input);

        if (found === undefined) {
          found = nodeLoads(input, inputs, projectRoot, formatOf, importsOnly);
          seenAs.set(input, found);
        }

        return found;
      };
    const importsLoad = memo(imports, true);
    const loadsInNode = memo(loads, false);
    // Each file compiled on its own, like the loader does, once a call
    let each: Map<string, Compiled> | null | undefined;
    const links = new Map<string, boolean>();
    const linksInNode = (input: string) => {
      let found = links.get(input);

      if (found === undefined) {
        each ??= compileEach(inputs, projectRoot);
        found =
          each !== null &&
          namesLink(input, inputs, each, formatOf, projectRoot);
        links.set(input, found);
      }

      return found;
    };
    // Once a run, each test file's bundle compares them
    const reals = new Map<string, string>();
    const realOf = (input: string) => {
      let found = reals.get(input);

      if (found === undefined) {
        found = safeRealpath(resolve(projectRoot, input));
        reals.set(input, found);
      }

      return found;
    };
    // What one file reaches, a package or built-in by its name
    const reachedFrom = (from: string) => {
      const found = new Set<string>();
      const named = new Set<string>();
      const walk = (input: string) => {
        if (found.has(input) || !inputs[input]) return;
        found.add(input);

        // Itself mocked, an import of it is. What it imports, it keeps.
        if (input !== from && statics.has(input)) return;

        for (const edge of inputs[input].imports) {
          // Imports only: a mock doesn't take a require()
          if (
            edge.kind !== "import-statement" &&
            edge.kind !== "dynamic-import"
          )
            continue;
          if (edge.external) named.add(`${EXTERNAL}${edge.path}`);
          else walk(edge.path);
        }
      };

      walk(from);

      return [...[...found].map(realOf), ...named];
    };

    // Each import() target with all it reaches, if Node loads all of it
    for (const target of new Set(lazy)) {
      const all = new Set<string>();
      const named = new Set<string>();

      closure(target, all, named);

      const fresh = [...all].filter((input) => !seen.has(input));

      if (
        ![...all].some((input) =>
          own.has(safeRealpath(resolve(projectRoot, input))),
        ) &&
        !reachesOwnPackage(target, named) &&
        // One that imports unrift may add hooks at its top level: shared,
        // they'd run for the first test file only. Bundled, for each.
        ![...named].some((spec) => isUnrift(packageNamed(spec))) &&
        fresh.every(importsLoad) &&
        fresh.every(loadsInNode) &&
        fresh.every(linksInNode)
      ) {
        for (const input of fresh) {
          seen.add(input);
          reaches.set(realOf(input), reachedFrom(input));
        }
      }
    }

    const files = [...seen]
      .map((input) => resolve(projectRoot, input))
      .filter((path) => CODE.test(path) && existsSync(path));

    return {
      files,
      lazy: files.flatMap((f) => {
        const all = reaches.get(safeRealpath(f));

        return all ? [[f, all] as [string, string[]]] : [];
      }),
    };
  } catch {
    // One that doesn't build, an import() of a file that isn't there yet
    // say, leaves the others' graphs: each on its own
    return entries.length > 1
      ? merged(
          await Promise.all(entries.map((e) => importGraph([e], matchers))),
        )
      : { files: [], lazy: [] };
  }
}

/**
 * Whether Node loads this file of the import graph the way the bundle
 * would: its kind of file, what it imports, and no `__dirname` or `require`
 * in an ES module, which only the bundle gives it.
 */
function nodeLoads(
  input: string,
  inputs: Metafile["inputs"],
  projectRoot: string,
  formatOf: (path: string) => "module" | "commonjs" = moduleFormat,
  importsOnly = false,
): boolean {
  const path = resolve(projectRoot, input);

  if (!CODE.test(path)) return false;

  const ts = /\.[cm]?ts$/.test(path);
  const commonJs = formatOf(path) === "commonjs";

  for (const edge of inputs[input].imports) {
    if (edge.external) continue;

    const spec = edge.original ?? edge.path;

    // A tsconfig path, say
    if (!spec.startsWith(".") && !isAbsolute(spec)) return false;

    const target = resolve(projectRoot, edge.path);
    // A require(), or a static import in TypeScript compiled to CommonJS.
    // An import() stays one in CommonJS, resolved like an ES module's.
    const require =
      edge.kind === "require-call" ||
      (ts && commonJs && edge.kind !== "dynamic-import");

    // An ES module gets only the names Node's lexer finds in CommonJS, the
    // bundle any
    if (!require && formatOf(target) === "commonjs") return false;

    // The file Node finds first is the bundle's: CommonJS tries .js and an
    // index.js, an ES module the name as written, then the loader what
    // tsSpecifiers gives from a TypeScript file. A folder's package.json
    // main only the bundle reads.
    const dir = dirname(path);

    if (require && existsSync(join(resolve(dir, spec), "package.json"))) {
      return false;
    }

    const names = [
      spec,
      ...(require ? [`${spec}.js`, `${spec}.json`, `${spec}/index.js`] : []),
      ...(ts && spec.startsWith(".") ? tsSpecifiers(spec) : []),
    ];
    const first = names.map((name) => resolve(dir, name)).find(isFile);

    if (first !== target) return false;
  }

  // What it imports is fine, its own text is looked at after
  if (importsOnly) return true;

  // Written as an ES module in a CommonJS package: Node gives an import of
  // it its module.exports, the bundle its exports. Bundled, like before.
  if (formatOf(path) === "commonjs" && writtenAsModule(path)) return false;

  if (/\.c[jt]s$/.test(path)) return true;

  let text: string;

  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }

  // An ES module, told like Node and the loader tell it, has none of
  // CommonJS: the bundle gives it those, Node doesn't
  const esm = formatOf(path) === "module";
  if (!esm) return true;

  text = codeOf(path, text);

  // One it binds itself at its top level, `const require = createRequire(
  // ...)` say, is its own. Only a line that starts with the binding: one in
  // a function or a `declare` block is indented, `declare const` is
  // dropped.
  const declares = (name: string) =>
    new RegExp(`^(export\\s+)?(const|let|var)\\s+${name}\\s*[:=]`, "m").test(
      text,
    );
  const uses: Record<string, RegExp> = {
    __dirname: /\b__dirname\b/,
    __filename: /\b__filename\b/,
    require: /(^|[^.\w])require\b/m,
    module: /\bmodule\.exports\b/,
    exports: /(^|[^.\w])exports\./m,
  };

  return Object.entries(uses).every(
    ([name, use]) => !use.test(text) || declares(name),
  );
}

type Compiled = { code: string; exports: string[] };

/**
 * The project's code files of the graph, each compiled on its own like the
 * loader compiles them: what Node links. Null if it doesn't build.
 */
function compileEach(
  inputs: Metafile["inputs"],
  projectRoot: string,
): Map<string, Compiled> | null {
  const files = Object.keys(inputs).filter(
    (input) => CODE.test(input) && !input.includes("node_modules"),
  );

  try {
    const result = buildSync({
      entryPoints: files.map((input) => resolve(projectRoot, input)),
      absWorkingDir: projectRoot,
      outdir: join(projectRoot, ".unrift-links"),
      outbase: projectRoot,
      // x.ts next to x.js, say: each by its own name
      entryNames: "[dir]/[name]-[hash]",
      bundle: false,
      write: false,
      metafile: true,
      format: "esm",
      platform: "node",
      target: "node22",
      logLevel: "silent",
    });
    const texts = new Map(result.outputFiles.map((f) => [f.path, f.text]));
    const found = new Map<string, Compiled>();

    for (const [out, meta] of Object.entries(result.metafile.outputs)) {
      if (!meta.entryPoint) continue;

      found.set(meta.entryPoint, {
        code: texts.get(resolve(projectRoot, out)) ?? "",
        exports: meta.exports,
      });
    }

    return found;
  } catch {
    return null;
  }
}

// What an ES module asks of another, as esbuild prints it
const NAMED =
  /^(import|export)\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*"([^"]+)"/gm;
const DEFAULT = /^import\s+([\w$]+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*"([^"]+)"/gm;
const STAR = /^export\s+\*\s+from\s*"([^"]+)"/gm;

/**
 * Whether each name an ES module imports or re-exports from another file of
 * the graph is one Node finds there. Compiled on its own, a re-export of a
 * type stays a name, the bundle knows it's none.
 */
function namesLink(
  input: string,
  inputs: Metafile["inputs"],
  each: Map<string, Compiled>,
  formatOf: (path: string) => "module" | "commonjs",
  projectRoot: string,
): boolean {
  const own = each.get(input);

  if (!own || formatOf(resolve(projectRoot, input)) !== "module") return true;

  const targetOf = (from: string, spec: string) =>
    inputs[from]?.imports.find(
      (edge) => !edge.external && (edge.original ?? edge.path) === spec,
    )?.path;
  const exportsOf = (file: string, seen = new Set<string>()): Set<string> => {
    const names = new Set<string>();
    const compiled = each.get(file);

    if (!compiled || seen.has(file)) return names;
    seen.add(file);

    for (const name of compiled.exports) names.add(name);

    for (const [, spec] of compiled.code.matchAll(STAR)) {
      const target = targetOf(file, spec);

      if (target) for (const name of exportsOf(target, seen)) names.add(name);
    }

    return names;
  };
  const asked: Array<[string, string]> = [];

  for (const [, , list, spec] of own.code.matchAll(NAMED)) {
    for (const part of list.split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0];

      if (name) asked.push([spec, name]);
    }
  }

  for (const [, , spec] of own.code.matchAll(DEFAULT)) {
    asked.push([spec, "default"]);
  }

  return asked.every(([spec, name]) => {
    const target = targetOf(input, spec);

    // A package, or what isn't compiled here, Node finds as it is
    if (
      !target ||
      !each.has(target) ||
      formatOf(resolve(projectRoot, target)) !== "module"
    ) {
      return true;
    }

    return exportsOf(target).has(name);
  });
}

/**
 * The code alone, so a word in a comment or a string isn't a use: esbuild
 * drops the comments, the strings are emptied. Lines stay lines.
 */
function codeOf(path: string, text: string): string {
  try {
    const { code } = transformSync(text, {
      loader: /\.[cm]?tsx?$/.test(path)
        ? path.endsWith("x")
          ? "tsx"
          : "ts"
        : path.endsWith("x")
          ? "jsx"
          : "js",
      logLevel: "silent",
    });

    return code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
  } catch {
    return text;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const SHARED_CJS = "unrift-shared-cjs";

// By a run's list, every test file of the run gets the same one
const reachMaps = new WeakMap<object, Map<string, string[]>>();
const reachKeys = new WeakMap<object, string>();

function reachMap(lazy: Array<[string, string[]]>): Map<string, string[]> {
  let map = reachMaps.get(lazy);

  if (!map) {
    map = new Map(lazy.map(([f, all]) => [safeRealpath(f), all]));
    reachMaps.set(lazy, map);
  }

  return map;
}

/** Whether a test file may call mock.module, like moduleMockCalls looks. */
function mightMock(filePath: string, mode: Mode): boolean {
  if (mode !== "bundle-test") return false;

  try {
    return readFileSync(filePath, "utf8").includes("mock");
  } catch {
    return true;
  }
}

/** Short, for the cache key: what each file shared through import() reaches. */
function reachKey(lazy: Array<[string, string[]]>): string {
  if (lazy.length === 0) return "";

  let key = reachKeys.get(lazy);

  if (key === undefined) {
    const hash = createHash("sha256");

    for (const [f, all] of lazy) hash.update(`${f}=${all.join(",")}\0`);

    key = hash.digest("hex");
    reachKeys.set(lazy, key);
  }

  return key;
}
// A package or built-in an import() target reaches, by its name
const EXTERNAL = "external:";

function sharedPlugin(
  testFile: string,
  files: string[],
  commonJs: string[],
  lazy: Array<[string, string[]]>,
  mocked: string[],
): Plugin {
  const paths = new Set(files.flatMap((f) => [f, safeRealpath(f)]));
  const cjs = new Set(commonJs.flatMap((f) => [f, safeRealpath(f)]));
  // Real paths already, from importGraph. Only a test that mocks needs it.
  const reaches =
    mocked.length > 0 ? reachMap(lazy) : new Map<string, string[]>();

  return {
    name: "unrift-shared",
    setup(build) {
      let mocks: Promise<Set<string>> | undefined;
      // The files the test mocks, found from it like the mock plugin does
      const mockedPaths = () =>
        (mocks ??= Promise.all(
          mocked.map((spec) =>
            build.resolve(spec, {
              kind: "import-statement",
              resolveDir: dirname(testFile),
              importer: testFile,
              pluginData: { unriftSkip: true },
            }),
          ),
        ).then(
          (found) =>
            new Set([
              ...found.flatMap((r) =>
                r.errors.length > 0 || r.external ? [] : [safeRealpath(r.path)],
              ),
              // A package or built-in by its name, as the mock plugin takes it
              ...mocked.map((spec) => `${EXTERNAL}${spec}`),
            ]),
        ));

      // Every import, a path alias can lead to one too
      build.onResolve({ filter: /.*/ }, async (args) => {
        // The mock plugin's own lookups, and ours, use the same mark: each
        // resolving through the other would never end. The mocks' prelude
        // has it too, so it gets the real module, which is shared all the same.
        if (
          (args.pluginData?.unriftSkip && args.namespace !== PRELUDE) ||
          args.kind === "entry-point"
        ) {
          return;
        }
        // Node can't require() a URL, a required one stays in the bundle
        if (args.kind === "require-call" || args.kind === "require-resolve")
          return;

        const found = await build.resolve(args.path, {
          kind: args.kind,
          importer: args.importer,
          resolveDir: args.resolveDir,
          pluginData: { unriftSkip: true },
        });

        if (found.errors.length > 0 || found.external || !paths.has(found.path))
          return undefined;

        const all = reaches.get(safeRealpath(found.path));

        if (all) {
          const mine = await mockedPaths();

          // The test's own then, with its mocks
          if (all.some((f) => mine.has(f))) return undefined;
        }

        // Imported by Node, the test would see Node's named and default
        // exports instead of the bundle's. Required, it's the same module.
        if (cjs.has(found.path))
          return { path: found.path, namespace: SHARED_CJS };

        return { path: pathToFileURL(found.path).href, external: true };
      });

      build.onLoad({ filter: /.*/, namespace: SHARED_CJS }, (args) => ({
        contents: `module.exports = process.getBuiltinModule("node:module").createRequire(${JSON.stringify(args.path)})(${JSON.stringify(args.path)});\n`,
        loader: "js",
      }));
    },
  };
}

export async function toImportUrl(
  filePath: string,
  mode: Mode = "bundle-test",
  options: TransformOptions = {},
): Promise<string> {
  if (!isTsLike(filePath)) return pathToFileURL(filePath).href;

  const coverage = options.coverage ?? false;
  const shared = (options.shared ?? []).filter((f) => f !== filePath);
  const sharedCommonJs = options.sharedCommonJs ?? [];
  const lazy = options.lazy ?? [];
  // Only a test that mocks bundles by what they reach
  const key: CacheKey = `${mode}:${coverage ? "cov" : ""}:${shared.join("\0")}:${sharedCommonJs.join("\0")}:${mightMock(filePath, mode) ? reachKey(lazy) : ""}:${filePath}`;

  usedIn.set(key, generation);

  const existing = cache.get(key);

  if (existing && inputsUnchanged(existing)) {
    // Back to what last built, an earlier failure is over
    failedInputs.delete(key);

    return existing.outUrl;
  }

  const projectRoot = findProjectRoot(dirname(filePath));
  const selfHost = readPackageName(projectRoot) === "@unrift/core";

  const cacheRoot = pickCacheRoot(projectRoot, selfHost);

  if (process.env.UNRIFT_DEBUG === "1") {
    console.log("[unrift] cacheRoot:", cacheRoot, "selfHost:", selfHost);
  }

  // Only create the self-link in safe cache roots (temp/env outside project)
  if (selfHost) {
    ensureSelfLink(cacheRoot, projectRoot);
  }

  const outDir = cacheDirForMode(cacheRoot, mode);

  ensureDir(outDir);

  // Node reports the bundle by its real path (macOS /var is a symlink), so
  // write it there and the source map's relative paths resolve from it.
  const realOutDir = safeRealpath(outDir);

  let inputs: CacheEntry["inputs"];
  let outFile: string;

  try {
    const source = mode === "bundle-test" ? readFileSync(filePath, "utf8") : "";
    const mocks = moduleMockCalls(source, filePath);
    const result = await build({
      entryPoints: [filePath],
      // Only sets where the source map's paths are relative to, the real
      // name needs the inputs
      outfile: join(realOutDir, "bundle.mjs"),
      write: false,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      packages: "external",
      external: ["@unrift/*", "@unrift/core", "@unrift/core/*"],
      absWorkingDir: projectRoot,
      inject: [resolveInjectedGlobals()],
      define: {
        __dirname: "injectedDirname",
        __filename: "injectedFilename",
        require: "injectedRequire",
      },
      sourcemap: "inline",
      sourcesContent: true,
      // An export no test imports would be dropped and never count as uncovered
      treeShaking: !coverage,
      metafile: true,
      logLevel: "silent",
      // Mocks first, a mocked shared module is the mock
      plugins: [
        ...(mocks.calls.length > 0
          ? [
              moduleMockPlugin(
                filePath,
                source,
                mocks,
                resolveInjectedGlobals(),
              ),
            ]
          : []),
        ...(shared.length > 0
          ? [
              sharedPlugin(
                filePath,
                shared,
                sharedCommonJs,
                lazy,
                mocks.calls.flatMap((c) =>
                  c.kind === "module" ? [c.spec] : [],
                ),
              ),
            ]
          : []),
      ],
    });

    // Inputs that aren't files on disk (esbuild's own) can't change
    inputs = Object.keys(result.metafile.inputs).flatMap((input) => {
      const path = resolve(projectRoot, input);
      const hash = hashFile(path);

      return hash === null ? [] : [{ path, hash }];
    });

    // Named after every input, not just the entry. Node caches a module by
    // its URL, so a config rebuilt for an edited import needs a new one.
    outFile = cacheOutPath(
      realOutDir,
      filePath,
      hashString(inputs.map((i) => `${i.path}\0${i.hash}`).join("\n")),
      coverage,
    );
    // Another worker may be writing or importing the same bundle, a rename
    // never leaves a half-written file
    const tmp = `${outFile}.${process.pid}.${threadId}.tmp`;

    writeFileSync(tmp, result.outputFiles[0].contents);
    renameSync(tmp, outFile);
  } catch (err) {
    const errors = (err as { errors?: Array<{ location?: { file: string } }> })
      .errors;

    failedInputs.set(key, [
      filePath,
      ...(errors ?? []).flatMap((e) =>
        e.location ? [resolve(projectRoot, e.location.file)] : [],
      ),
    ]);

    const msg = err instanceof Error ? err.message : String(err);

    if (
      msg.includes("Cannot find module") ||
      msg.includes("MODULE_NOT_FOUND")
    ) {
      throw new Error(
        `esbuild is required but could not be loaded. Run: npm install esbuild\n\nOriginal error: ${msg}`,
      );
    }

    throw err;
  }

  const outUrl = pathToFileURL(outFile).href;

  cache.set(key, { outUrl, inputs });
  failedInputs.delete(key);

  return outUrl;
}
