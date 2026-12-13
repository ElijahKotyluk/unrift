import {
  watch as nodeWatch,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  type FSWatcher,
} from "node:fs";
import { fileURLToPath } from "node:url";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  join,
  sep,
} from "node:path";

import {
  loadConfig,
  loadConfigFromPath,
  type LoadedConfig,
} from "./utils/loadConfig.js";

import {
  bundledFiles,
  cleanUnriftCaches,
  isSubpath,
  startBundleRun,
} from "./utils/transform.js";
import { colors } from "./utils/colors.js";
import {
  discoverTestFiles,
  isTestFileName,
} from "./utils/discoverTestFiles.js";
import { runEngine } from "./run.js";
import type { TestResult } from "./suite.js";
import type { SnapshotSummary } from "./snapshot/state.js";
import {
  assertValidCoverageConfig,
  checkThresholds,
  formatCoverageTable,
  writeCoverageReports,
  type CoverageReporter,
  type CoverageSummary,
} from "./coverage/report.js";

import { normalizePath } from "./utils/normalizePath.js";
import { isOwnWrite, stampIfWritten } from "./utils/ownWrites.js";
import { resolveImport } from "./utils/moduleMockPlugin.js";
import { safeRegExp, isGlobPattern, globToRegex } from "./utils/helpers.js";
import { TaskStatus } from "./types.js";

/**
 * Captured at module load so the runner's own timing measurements
 * aren't affected by user mocks (e.g. mock.useFakeTimers patches performance.now).
 */
const realPerformanceNow = performance.now.bind(performance);

interface RunnerOptions {
  configPath?: string;
  testDir?: string;
  pattern?: RegExp;
  grep?: RegExp;
  timeoutMs?: number;
  workers?: number;
  bail?: boolean;
  debug?: boolean;
  list?: boolean;
  json?: boolean;
  cacheClean?: boolean;
  updateSnapshots?: boolean;
  coverage?: boolean;
  coverageReporters?: string[];
}

type JsonReport = {
  ok: boolean;
  failed: number;
  passed: number;
  skipped: number;
  todo: number;
  total: number;
  bail: boolean;
  timeoutMs?: number;
  testDir: string;
  configPath?: string | null;
  files: string[];
  durationMs: number;
  snapshots?: SnapshotSummary;
  coverage?: CoverageSummary & { failures: string[]; reports: string[] };
  results: Array<{
    description: string;
    status: TaskStatus;
    durationMs: number;
    attempts?: number;
    error?: { message: string; stack?: string };
  }>;
};

function debugLog(
  enabled: boolean | undefined,
  json: boolean | undefined,
  ...args: unknown[]
) {
  // Keep stdout clean for --json mode; use stderr for debug.
  if (!enabled) return;
  (json ? console.error : console.log)(...args);
}

const regExpCache = new Map<string, RegExp>();

function getCachedRegExp(pattern: string): RegExp {
  let re = regExpCache.get(pattern);

  if (!re) {
    re = isGlobPattern(pattern) ? globToRegex(pattern) : safeRegExp(pattern);
    regExpCache.set(pattern, re);
  }

  return re;
}

function matchesAnyPattern(
  fileAbs: string,
  patterns: string[],
  baseDir: string,
): boolean {
  const absolutePath = normalizePath(fileAbs);
  const relativePath = normalizePath(relative(baseDir, fileAbs));

  return patterns.some((pattern) => {
    const re = getCachedRegExp(pattern);

    return re.test(relativePath) || re.test(absolutePath);
  });
}

function filterByIncludesExcludes(
  files: string[],
  baseDir: string,
  includes?: string[],
  excludes?: string[],
): string[] {
  let filtered = files;

  if (includes && includes.length > 0) {
    filtered = filtered.filter((file) =>
      matchesAnyPattern(file, includes, baseDir),
    );
  }

  if (excludes && excludes.length > 0) {
    filtered = filtered.filter(
      (file) => !matchesAnyPattern(file, excludes, baseDir),
    );
  }

  return filtered;
}

function filterStack(stack: string): string {
  const lines = stack.split("\n");
  const message: string[] = [];
  const frames: string[] = [];

  for (const line of lines) {
    if (line.trimStart().startsWith("at ")) {
      frames.push(line);
    } else {
      message.push(line);
    }
  }

  const filtered = frames.filter((line) => {
    if (line.includes("node:")) return false;
    if (line.includes("/@unrift/core/dist/")) return false;
    if (line.includes("/unrift/dist/")) return false;
    if (line.includes("/dist/esm/")) return false;

    return true;
  });

  const kept = filtered.length > 0 ? filtered : frames;

  return [...message, ...kept].join("\n");
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;

  return `${(ms / 1000).toFixed(2)}s`;
}

function getFileHeadingFromDescription(description: string): string | null {
  const index = description.indexOf("›");

  if (index !== -1) return description.slice(0, index).trim();

  // A file's own result, like "a.spec.ts > [import]". The run's own ones
  // ("root > [worker]") have no file.
  const own = /^(.*) > \[[^\]]+\]$/.exec(description);

  return own && own[1] !== "root" ? own[1] : null;
}

function shortenPath(absPath: string): string {
  const cwd = normalizePath(process.cwd());
  const norm = normalizePath(absPath);

  if (norm.startsWith(cwd + "/")) return norm.slice(cwd.length + 1);

  return norm;
}

function horizontalRule(label?: string): string {
  const width = Math.min(process.stdout.columns || 80, 80);

  if (!label) return colors.dim("─".repeat(width));

  const padding = 2;
  const labelLen = label.length + padding * 2;
  const sideLen = Math.max(1, Math.floor((width - labelLen) / 2));
  const left = "─".repeat(sideLen);
  const right = "─".repeat(Math.max(1, width - sideLen - labelLen));

  return (
    colors.dim(`${left}${"─".repeat(padding)}`) +
    label +
    colors.dim(`${"─".repeat(padding)}${right}`)
  );
}

type FileGroup = {
  heading: string;
  results: TestResult[];
};

function groupResultsByFile(results: TestResult[]): FileGroup[] {
  const groups: FileGroup[] = [];
  let current: FileGroup | null = null;

  for (const result of results) {
    const heading = getFileHeadingFromDescription(result.description);
    const key = heading ?? "";

    if (!current || current.heading !== key) {
      current = { heading: key, results: [] };
      groups.push(current);
    }

    current.results.push(result);
  }

  return groups;
}

function getFileStats(group: FileGroup) {
  let pass = 0;
  let fail = 0;
  let skip = 0;
  let todoCount = 0;
  let totalDuration = 0;

  for (const r of group.results) {
    if (r.status === TaskStatus.Pass) pass++;
    else if (r.status === TaskStatus.Fail) fail++;
    else if (r.status === TaskStatus.Skipped) skip++;
    else if (r.status === TaskStatus.Todo) todoCount++;
    totalDuration += r.durationMs;
  }

  return {
    pass,
    fail,
    skip,
    todo: todoCount,
    total: group.results.length,
    totalDuration,
  };
}

function extractTestName(description: string): string {
  // A file's own result is its label, under the file's heading
  if (
    getFileHeadingFromDescription(description) !== null &&
    !description.includes("›")
  ) {
    return description.replace(/^.* > (\[[^\]]+\])$/, "$1");
  }

  // Remove the file heading and first suite separator, keep nested describe structure
  return description.replace(/^.*?›\s*/, "");
}

const MAX_OBSOLETE_SHOWN = 20;

/** Grouped by .snap file, so a rename is easy to tell from a snapshot that only runs sometimes. */
function formatObsolete(keys: SnapshotSummary["obsoleteKeys"]): string {
  const lines: string[] = [];
  let lastFile = "";

  for (const { file, key } of keys.slice(0, MAX_OBSOLETE_SHOWN)) {
    if (file !== lastFile) {
      lines.push(`   ${colors.dim(shortenPath(file))}`);
      lastFile = file;
    }

    lines.push(`     ${colors.yellow("›")} ${key}`);
  }

  if (keys.length > MAX_OBSOLETE_SHOWN) {
    lines.push(colors.dim(`     and ${keys.length - MAX_OBSOLETE_SHOWN} more`));
  }

  return lines.join("\n");
}

function formatSnapshotSummary(s: SnapshotSummary): string {
  const parts: string[] = [];

  if (s.added > 0) parts.push(colors.green(`${s.added} written`));
  if (s.updated > 0) parts.push(colors.green(`${s.updated} updated`));
  if (s.removed > 0) parts.push(colors.green(`${s.removed} removed`));
  if (s.failed > 0) parts.push(colors.red(`${s.failed} failed`));
  if (s.obsolete > s.removed) {
    parts.push(colors.yellow(`${s.obsolete - s.removed} obsolete`));
  }

  if (parts.length === 0) return "";

  return `${colors.dim("snapshots:")} ${parts.join(colors.dim("  ·  "))}`;
}

export async function runTestsCLI(options: RunnerOptions = {}) {
  regExpCache.clear();
  const runStart = realPerformanceNow();

  // Cache clean mode
  if (options.cacheClean) {
    const projectRoot = process.cwd();
    const result = cleanUnriftCaches(projectRoot);

    if (options.json) {
      console.log(JSON.stringify({ ok: true, cleaned: result }, null, 2));
    } else {
      const lines: string[] = [];
      if (result.projectCacheDeleted) lines.push("✔ deleted project cache");
      if (result.tempCacheDeleted) lines.push("✔ deleted temp cache");
      if (lines.length === 0) lines.push("- nothing to clean");
      console.log(lines.join("\n"));
    }

    return;
  }

  // Load config and capture its directory so testDir can be relative to it
  const loaded: LoadedConfig | null = options.configPath
    ? await loadConfigFromPath(options.configPath)
    : await loadConfig(process.cwd());

  const config = loaded?.config ?? null;
  const configDir = loaded?.configDir ?? process.cwd();
  const resolvedConfigPath = loaded?.configPath ?? null;

  debugLog(options.debug, options.json, "Using config:", {
    configPath: resolvedConfigPath,
    configDir,
    config,
  });

  // Test dir is relative to config dir if config is loaded
  const testDir = resolve(
    configDir,
    config?.testDir ?? options.testDir ?? "test",
  );

  let files = discoverTestFiles(testDir);

  lastTestFiles = new Set(files.map((f) => resolve(f)));

  const pattern =
    options.pattern ??
    (config?.pattern ? safeRegExp(config.pattern) : undefined);

  if (pattern) {
    files = files.filter((f) => pattern.test(normalizePath(f)));
  }

  files = filterByIncludesExcludes(
    files,
    testDir,
    config?.includes,
    config?.excludes,
  ).sort((a, b) => normalizePath(a).localeCompare(normalizePath(b)));

  debugLog(options.debug, options.json, "Discovered test files:", files);

  // List mode
  if (options.list) {
    if (options.json) {
      console.log(
        JSON.stringify(
          { files: files.map(normalizePath), count: files.length },
          null,
          2,
        ),
      );
    } else {
      for (const file of files) console.log(file);
      if (options.debug) console.log(`\n${files.length} file(s)`);
    }

    return;
  }

  // No test files found
  if (files.length === 0) {
    const dir = normalizePath(testDir);

    if (options.json) {
      const report: JsonReport = {
        ok: false,
        failed: 0,
        passed: 0,
        skipped: 0,
        todo: 0,
        total: 0,
        bail: options.bail ?? config?.bail ?? false,
        timeoutMs: options.timeoutMs ?? config?.timeoutMs,
        testDir: dir,
        configPath: resolvedConfigPath,
        files: [],
        durationMs: realPerformanceNow() - runStart,
        results: [],
      };

      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `\n ${colors.boldYellow("!")} No test files found in ${colors.bold(dir)}\n`,
      );
    }

    process.exitCode = 1;

    return;
  }

  const timeoutMs = options.timeoutMs ?? config?.timeoutMs;
  const bail = options.bail ?? config?.bail ?? false;

  const coverageConfig = config?.coverage;
  const coverageOn = options.coverage ?? coverageConfig?.enabled ?? false;
  let reporters: CoverageReporter[] = [];

  if (coverageOn) {
    const named: unknown =
      options.coverageReporters ??
      (coverageConfig?.reporter === undefined
        ? ["text"]
        : [coverageConfig.reporter].flat());

    assertValidCoverageConfig(named, coverageConfig?.thresholds);
    reporters = named;
  }

  const engine = await runEngine({
    files,
    timeoutMs,
    bail,
    grep: options.grep,
    retries: config?.retries,
    // From the config's folder, like testDir. A package too: from unrift's
    // own folder it wouldn't be found when unrift is linked.
    matchers:
      config?.matchers &&
      (await Promise.all(
        config.matchers.map(async (spec) =>
          typeof spec !== "string" || isAbsolute(spec)
            ? spec
            : spec.startsWith("file:")
              ? fileURLToPath(spec)
              : spec.startsWith(".")
                ? resolve(configDir, spec)
                : await resolveMatcherPackage(spec, configDir),
        ),
      )),
    workers: options.workers ?? config?.workers,
    updateSnapshots: options.updateSnapshots ? "all" : undefined,
    coverage: coverageOn
      ? {
          root: configDir,
          include: coverageConfig?.include,
          exclude: coverageConfig?.exclude,
        }
      : undefined,
  });

  debugLog(options.debug, options.json, "Only mode:", engine.isOnly);

  const results = engine.results;

  let total = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let todo = 0;

  const failures: typeof results = [];
  const serializedResults: JsonReport["results"] = [];

  for (const result of results) {
    total++;

    if (result.status === TaskStatus.Pass) passed++;
    else if (result.status === TaskStatus.Skipped) skipped++;
    else if (result.status === TaskStatus.Fail) failed++;
    else if (result.status === TaskStatus.Todo) todo++;

    if (result.status === TaskStatus.Fail) failures.push(result);

    serializedResults.push({
      description: result.description,
      status: result.status,
      durationMs: result.durationMs ?? 0,
      attempts:
        result.attempts && result.attempts > 1 ? result.attempts : undefined,
      error: result.error
        ? { message: result.error.message, stack: result.error.stack }
        : undefined,
    });
  }

  const snapshots = engine.snapshots;
  const coverage = engine.coverage;
  const coverageReports = coverage
    ? writeCoverageReports(
        coverage.files,
        coverage.summary,
        reporters,
        resolve(configDir, coverageConfig?.reportsDirectory ?? "coverage"),
      )
    : [];
  const coverageFailures = coverage
    ? checkThresholds(coverage.summary.total, coverageConfig?.thresholds)
    : [];

  // Obsolete snapshots fail the run until they're removed with -u, and so
  // does a snapshot that couldn't be read or written
  const obsoleteLeft = snapshots.obsolete - snapshots.removed;
  const ok =
    failed === 0 &&
    obsoleteLeft === 0 &&
    snapshots.errors.length === 0 &&
    coverageFailures.length === 0;
  const durationMs = realPerformanceNow() - runStart;

  // JSON mode: stdout must be JSON only
  if (options.json) {
    const report: JsonReport = {
      ok,
      failed,
      passed,
      skipped,
      todo,
      total,
      bail,
      timeoutMs,
      testDir: normalizePath(testDir),
      configPath: resolvedConfigPath,
      files: files.map(normalizePath),
      durationMs,
      snapshots: {
        ...snapshots,
        filesWritten: snapshots.filesWritten.map(normalizePath),
        obsoleteKeys: snapshots.obsoleteKeys.map(({ file, key }) => ({
          file: normalizePath(file),
          key,
        })),
        inlineSkipped: snapshots.inlineSkipped.map(normalizePath),
        errors: snapshots.errors.map(({ file, message }) => ({
          file: normalizePath(file),
          message,
        })),
      },
      coverage: coverage && {
        total: coverage.summary.total,
        files: coverage.summary.files.map((f) => ({
          ...f,
          file: normalizePath(f.file),
        })),
        failures: coverageFailures,
        reports: coverageReports.map(normalizePath),
      },
      results: serializedResults,
    };

    console.log(JSON.stringify(report, null, 2));

    // From the results only, a test that set it doesn't decide
    process.exitCode = ok ? 0 : 1;

    return;
  }

  // Pretty reporting

  const groups = groupResultsByFile(results);

  // File-by-file results
  for (const group of groups) {
    const stats = getFileStats(group);
    const shortPath = shortenPath(group.heading);

    // File heading with inline summary
    const fileIcon =
      stats.fail > 0 ? colors.boldRed("✘") : colors.boldGreen("✓");
    const countParts: string[] = [];

    if (stats.pass > 0) countParts.push(colors.green(`${stats.pass} passed`));
    if (stats.fail > 0) countParts.push(colors.red(`${stats.fail} failed`));
    if (stats.skip > 0) countParts.push(colors.yellow(`${stats.skip} skipped`));
    if (stats.todo > 0) countParts.push(colors.magenta(`${stats.todo} todo`));

    const fileDuration = colors.dim(formatDuration(stats.totalDuration));
    const countSummary =
      colors.dim("(") + countParts.join(colors.dim(", ")) + colors.dim(")");

    console.log(
      `\n ${fileIcon} ${colors.bold(shortPath)} ${countSummary} ${fileDuration}`,
    );

    // Individual test results, indented
    let lastSuitePath = "";

    for (const result of group.results) {
      const testName = extractTestName(result.description);
      const parts = testName.split(" › ");
      const leaf = parts[parts.length - 1];
      const suitePath = parts.slice(0, -1).join(" › ");
      const depth = parts.length - 1;

      // Print suite name when it changes (depth > 0 guards against top-level it() tests)
      if (depth > 0 && suitePath && suitePath !== lastSuitePath) {
        const suiteIndent = "   " + "  ".repeat(Math.max(0, depth - 1));

        console.log(
          `${suiteIndent}${colors.dim("›")} ${colors.bold(parts[depth - 1])}`,
        );
        lastSuitePath = suitePath;
      }
      const indent = "   " + "  ".repeat(depth);
      const retried =
        result.attempts && result.attempts > 1
          ? colors.yellow(
              ` (${result.status === TaskStatus.Fail ? "failed" : "passed"} after ${result.attempts} attempts)`,
            )
          : "";

      if (result.status === TaskStatus.Pass) {
        const dur = colors.dim(formatDuration(result.durationMs ?? 0));

        console.log(
          `${indent}${colors.green("✔")} ${colors.dim(leaf)}${retried} ${dur}`,
        );
        continue;
      }

      if (result.status === TaskStatus.Fail) {
        const dur = colors.dim(formatDuration(result.durationMs ?? 0));

        console.log(
          `${indent}${colors.red("✘")} ${colors.boldRed(leaf)}${retried} ${dur}`,
        );
        continue;
      }

      if (result.status === TaskStatus.Skipped) {
        console.log(`${indent}${colors.yellow("↷")} ${colors.dim(leaf)}`);
        continue;
      }

      if (result.status === TaskStatus.Todo) {
        console.log(`${indent}${colors.magenta("○")} ${colors.dim(leaf)}`);
        continue;
      }
    }
  }

  // Failure details
  if (failures.length > 0) {
    console.log(`\n${horizontalRule(colors.boldRed(" FAILURES "))}\n`);

    failures.forEach((r, i) => {
      const heading = getFileHeadingFromDescription(r.description);
      // With its file, two files can have a test of the same name
      const testName = heading
        ? `${shortenPath(heading)} › ${extractTestName(r.description)}`
        : extractTestName(r.description);

      console.log(colors.boldRed(`  ${i + 1}) ${testName}`));

      if (r.error) {
        const errText = filterStack(r.error.stack ?? r.error.message);
        const lines = errText.split("\n");

        for (const line of lines) {
          // Highlight the "Received/Expected" lines differently
          if (line.trimStart().startsWith("Received:")) {
            console.log(colors.red(`     ${line.trim()}`));
          } else if (line.trimStart().startsWith("Expected:")) {
            console.log(colors.green(`     ${line.trim()}`));
          } else if (line.trim().startsWith("at ")) {
            console.log(colors.dim(`     ${line.trim()}`));
          } else {
            // Keep leading spaces, diffs (snapshots especially) need them
            console.log(`     ${colors.red(line.trimEnd())}`);
          }
        }
      }

      if (i < failures.length - 1) console.log("");
    });

    console.log(`\n${horizontalRule()}`);
  }

  if (coverage && reporters.includes("text")) {
    console.log(`\n${horizontalRule(colors.bold(" COVERAGE "))}\n`);

    if (coverage.files.length === 0) {
      console.log(
        `  ${colors.dim("No files to report, the tests didn't load any")}`,
      );
    } else {
      const [header, ...rows] = formatCoverageTable(
        coverage.summary,
        configDir,
      );

      console.log(`  ${colors.dim(header)}`);
      rows.forEach((row, i) =>
        console.log(`  ${i === rows.length - 1 ? colors.bold(row) : row}`),
      );
    }

    console.log(`\n${horizontalRule()}`);
  }

  // Summary
  console.log("");

  const summaryParts: string[] = [];

  if (passed > 0) summaryParts.push(colors.boldGreen(`${passed} passed`));
  if (failed > 0) summaryParts.push(colors.boldRed(`${failed} failed`));
  if (skipped > 0) summaryParts.push(colors.boldYellow(`${skipped} skipped`));
  if (todo > 0) summaryParts.push(colors.magenta(`${todo} todo`));

  const badge = ok ? colors.badgePass(" PASS ") : colors.badgeFail(" FAIL ");

  console.log(
    ` ${badge}  ${summaryParts.join(colors.dim("  ·  "))}  ${colors.dim("of")} ${colors.bold(String(total))} ${colors.dim("tests")}  ${colors.dim("in")} ${colors.bold(formatDuration(durationMs))}`,
  );

  console.log(
    `         ${colors.dim(`${files.length} test file${files.length === 1 ? "" : "s"}`)}${bail ? colors.dim("  ·  bail mode") : ""}`,
  );

  const snapshotLine = formatSnapshotSummary(snapshots);

  if (snapshotLine) console.log(`         ${snapshotLine}`);

  if (obsoleteLeft > 0) {
    console.log(
      `\n ${colors.boldYellow("!")} ${obsoleteLeft} obsolete snapshot${obsoleteLeft === 1 ? "" : "s"}, run with -u to remove ${obsoleteLeft === 1 ? "it" : "them"}`,
    );
    console.log(formatObsolete(snapshots.obsoleteKeys));
  }

  for (const { file, message } of snapshots.errors) {
    console.log(`\n ${colors.boldRed("✘")} ${shortenPath(file)}: ${message}`);
  }

  for (const failure of coverageFailures) {
    console.log(`\n ${colors.boldRed("✘")} ${failure}`);
  }

  for (const file of snapshots.inlineSkipped) {
    console.log(
      `\n ${colors.boldYellow("!")} ${shortenPath(file)} changed during the run, its inline snapshots weren't written`,
    );
  }

  console.log("");

  // From the results only, a test that set it doesn't decide
  process.exitCode = ok ? 0 : 1;
}

/**
 * Watch a directory tree for changes, calling `onChange` after a debounce.
 * Uses individual `fs.watch()` calls per directory so it works on all
 * platforms (Linux `fs.watch` does not support `recursive: true` before Node 22).
 * Returns a cleanup function to stop watching.
 */
async function resolveMatcherPackage(spec: string, dir: string) {
  const found = await resolveImport(spec, dir);

  if (found === null) {
    throw new Error(
      `Unrift: matchers package ${spec} can't be imported from ${dir}: it isn't installed there, or it has no export for import`,
    );
  }

  return found;
}

// The test files the last run found, for watch mode
let lastTestFiles = new Set<string>();

// Watch mode tells its own writes from the user's by what's in ownWrites.ts,
// stamped as they're written, by a worker too
function modifiedSince(path: string, time: number): boolean {
  try {
    return statSync(resolve(path)).mtimeMs >= time;
  } catch {
    return false;
  }
}

/** The path with links resolved, or as it is when it's gone. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// What an editor or the OS writes next to a file: Vim's swap files and the
// one it checks it can write with, Emacs' lock, autosave and backup files,
// JetBrains' save files, Finder's .DS_Store
const EDITOR_FILE =
  /^(\.DS_Store|4913|\..+\.sw[a-p]x?|\.#.*|#.*#|.*~|.*___jb_(tmp|old)___)$/;

// Code a test may import
const CODE_FILE = /\.[cm]?[jt]sx?$/;

function isEditorFile(path: string): boolean {
  return EDITOR_FILE.test(basename(path));
}

/**
 * The files under `dir` changed at `time` or later, in the folders
 * watchRecursive watches.
 */
function changedUnder(dir: string, time: number, found: string[] = []) {
  let entries;

  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of entries) {
    const path = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

      changedUnder(path, time, found);
    } else if (entry.isFile() && modifiedSince(path, time)) {
      found.push(path);
    }
  }

  return found;
}

function watchRecursive(
  dir: string,
  onChange: (filename: string, path: string) => void,
  debounceMs = 150,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  // Every path changed within the debounce, one may be a run's own write
  let changed = new Map<string, string>();
  function trigger(filename: string, path: string) {
    changed.set(path, filename);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const paths = changed;

      changed = new Map();
      for (const [path, filename] of paths) onChange(filename, path);
    }, debounceMs);
  }

  // A folder deleted and made again at the same path (like __snapshots__)
  // needs a new watcher, the old one stays on the deleted folder. Its watcher
  // is dropped when the delete is seen. Linux reuses inode numbers right away,
  // so the inode check is only a backup for a delete that wasn't seen.
  const watched = new Map<string, { watcher: FSWatcher; ino: number }>();

  function forget(path: string) {
    for (const [dir, { watcher }] of watched) {
      if (dir === path || dir.startsWith(path + sep)) {
        closeWatcher(watcher);
        watched.delete(dir);
      }
    }
  }

  // A folder made after startup (the first __snapshots__, a new test dir)
  // gets its own watcher, before its creation event is checked below
  function watchIfNewDir(path: string) {
    let ino: number;

    try {
      const st = statSync(path);

      if (!st.isDirectory()) return;
      ino = st.ino;
    } catch {
      forget(path);
      return;
    }

    const existing = watched.get(path);

    if (existing?.ino === ino) return;

    if (existing) {
      closeWatcher(existing.watcher);
      watched.delete(path);
    }

    const name = basename(path);

    if (!name.startsWith(".") && name !== "node_modules") watchDir(path);
  }

  function watchDir(d: string) {
    let ino: number;

    try {
      ino = statSync(d).ino;
    } catch {
      return;
    }

    try {
      const watcher = fsWatch(d, (_event, filename) => {
        if (filename) watchIfNewDir(join(d, filename));

        // Our own snapshot writes are told apart by isChange: a folder unrift
        // wrote in may hold a file the user changed too
        // macOS reports a change to the watched folder by its own name
        const path =
          !filename ||
          (filename === basename(d) && !existsSync(join(d, filename)))
            ? d
            : join(d, filename);

        trigger(filename ?? d, path);
      });

      // Deleting a watched folder can emit an error on some platforms
      watcher.on("error", () => {});
      watched.set(d, { watcher, ino });

      if (process.env.UNRIFT_DEBUG === "1")
        console.log(`[unrift] watching ${d}`);
    } catch {
      return;
    }

    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        entry.name !== "node_modules"
      ) {
        watchDir(join(d, entry.name));
      }
    }
  }

  // A test dir that doesn't exist yet is watched from when it's made
  const stopWaiting = waitForDir(dir, () => {
    watchDir(dir);
    trigger(dir, dir);
  });

  watchDir(dir);

  return () => {
    stopWaiting();
    if (timer) clearTimeout(timer);
    for (const { watcher } of watched.values()) closeWatcher(watcher);
  };
}

/**
 * Calls `onCreated` once `dir` is made, by watching the closest folder above
 * it that exists. Does nothing if it's already there.
 */
function waitForDir(dir: string, onCreated: () => void): () => void {
  let watcher: FSWatcher | null = null;
  const close = () => {
    if (watcher) closeWatcher(watcher);
    watcher = null;
  };

  const check = () => {
    close();
    if (existsSync(dir)) return;

    let parent = dirname(dir);

    while (!existsSync(parent) && dirname(parent) !== parent) {
      parent = dirname(parent);
    }

    try {
      watcher = fsWatch(parent, () => {
        if (!existsSync(dir)) return check();
        close();
        onCreated();
      });
      watcher.on("error", () => {});
    } catch {
      // Nothing above it to watch
    }
  };

  check();

  return close;
}

/**
 * Watch single files, calling `onChange` after a debounce. Each file's folder
 * is watched, not the file: an editor that saves by renaming a new file over
 * the old one would leave a watcher on the file looking at nothing.
 */
function watchFiles(
  onChange: (filename: string, path: string) => void,
  debounceMs = 150,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let changed = new Set<string>();
  let files = new Set<string>();
  const watched = new Map<string, { watcher: FSWatcher; ino: number }>();
  // Folders that are gone, watched for when they're made again
  const waiting = new Map<string, () => void>();
  // Folders that saw a file deleted or renamed since the last set(). The
  // folder itself may be deleted and made again, and Linux gives the new one
  // the same inode number, so these always get a new watcher.
  const renamed = new Set<string>();

  function trigger(path: string) {
    changed.add(path);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const paths = changed;

      changed = new Set();
      for (const path of paths) onChange(path, path);
    }, debounceMs);
  }

  function unwatch(d: string) {
    const entry = watched.get(d);

    if (entry) closeWatcher(entry.watcher);
    watched.delete(d);
    waiting.get(d)?.();
    waiting.delete(d);
  }

  function watchDir(d: string) {
    let ino: number;

    try {
      ino = statSync(d).ino;
    } catch {
      // Gone, rerun once it's back. Its files are probably back with it.
      waiting.set(
        d,
        waitForDir(d, () => {
          waiting.delete(d);
          watchDir(d);
          trigger(d);
        }),
      );
      return;
    }

    try {
      const watcher = fsWatch(d, (event, filename) => {
        if (event === "rename") renamed.add(d);
        if (!filename) return;

        const path = join(d, filename);

        if (files.has(path) && !isOwnWrite(path)) trigger(path);
      });

      watcher.on("error", () => {});
      watched.set(d, { watcher, ino });
    } catch {
      // Gone between the stat and the watch, the next set() tries again
    }
  }

  return {
    /** Replaces what's watched with these files. */
    set(paths: string[]) {
      files = new Set(paths.map((p) => resolve(p)));

      const dirs = new Set([...files].map((f) => dirname(f)));

      for (const d of [...watched.keys(), ...waiting.keys()]) {
        if (!dirs.has(d)) unwatch(d);
      }

      for (const d of dirs) {
        if (waiting.has(d)) continue;

        // Linux keeps a watcher on a deleted folder, not on one made again
        // at the same path
        const entry = watched.get(d);

        if (entry) {
          let ino: number | null = null;

          try {
            ino = statSync(d).ino;
          } catch {
            // Gone, watchDir waits for it
          }

          if (ino === entry.ino && !renamed.has(d)) continue;
          unwatch(d);
        }

        watchDir(d);
      }

      renamed.clear();
    },
    close() {
      if (timer) clearTimeout(timer);
      for (const d of [...watched.keys(), ...waiting.keys()]) unwatch(d);
    },
  };
}

// Every watcher, so a run can stop them from keeping the process alive:
// with nothing else left, Node says a file is stuck (settles in run.ts)
const watchers = new Set<FSWatcher>();
let holding = true;

function fsWatch(
  path: string,
  listener: (event: string, filename: string | null) => void,
): FSWatcher {
  const watcher = nodeWatch(path, listener);

  watchers.add(watcher);
  if (!holding) watcher.unref();

  return watcher;
}

function holdOpen(on: boolean) {
  holding = on;

  for (const watcher of watchers) {
    if (on) watcher.ref();
    else watcher.unref();
  }
}

function closeWatcher(watcher: FSWatcher) {
  watchers.delete(watcher);

  try {
    watcher.close();
  } catch {
    // ignore
  }
}

async function resolveDirs(options: RunnerOptions) {
  // Same logic as runTestsCLI
  const loaded = options.configPath
    ? await loadConfigFromPath(options.configPath)
    : await loadConfig(process.cwd());
  const configDir = loaded?.configDir ?? process.cwd();

  return {
    configDir,
    configPath: loaded?.configPath ?? null,
    testDir: resolve(
      configDir,
      loaded?.config.testDir ?? options.testDir ?? "test",
    ),
  };
}

function logWatching(testDir: string) {
  console.log(
    `\n ${colors.dim("↺")} ${colors.dim("Watching")} ${colors.bold(shortenPath(testDir))} ${colors.dim("for changes…  Ctrl+C to quit")}\n`,
  );
}

export async function watchTestsCLI(options: RunnerOptions = {}) {
  // The watchers start after the first run, a change made during it has a
  // later time than this
  const firstStart = Date.now();

  // Run once immediately
  startBundleRun();
  await runTestsCLI(options);

  let { testDir, configDir, configPath } = await resolveDirs(options);

  let running = false;
  // When the last run started
  let runStart = firstStart;
  // Like Jest's haste map: each file in the test dir and each one the last
  // run used, by mtime and size, as it was when the run started
  let known = new Map<string, string>();
  // What the last run used that was still there when it was done
  let usedAtEnd = new Set<string>();
  // Paths changed during a run, to name. A worker writes its snapshots
  // mid-run, which ones the run wrote itself is only known once it's done.
  const changedDuring = new Map<string, string>();

  // Source files and the config live outside the test dir. Watch the ones
  // the last run bundled, the test dir is already watched as a whole.
  const imports = watchFiles((filename, path) => rerun(filename, path));
  // A build that failed doesn't say what it imports, so until it builds
  // anything under the config's folder reruns
  let stopFallback: (() => void) | null = null;

  const watchImports = () => {
    const { files, failed } = bundledFiles();

    // The config is watched even when it didn't load (deleted, say), so
    // putting it back reruns
    if (configPath) files.push(configPath);

    imports.set(
      files.filter(
        (f) => !isSubpath(f, testDir) && !f.split(sep).includes("node_modules"),
      ),
    );

    if (failed && !stopFallback) {
      stopFallback = watchRecursive(configDir, rerun);
    } else if (!failed && stopFallback) {
      stopFallback();
      stopFallback = null;
    }
  };

  // What the last run used, and the config. One of them gone, or a folder
  // with one in it, is always a change. Snapshots deleted by hand are too.
  const usedFiles = () => [
    ...lastTestFiles,
    ...bundledFiles().files.map((f) => resolve(f)),
    ...(configPath ? [resolve(configPath)] : []),
  ];
  // A folder with one in it counts as one, deleted say
  const wasUsed = (path: string, used: string[]) => {
    const full = resolve(path);

    return used.some((f) => f === full || f.startsWith(full + sep));
  };
  const stampOf = (path: string) => {
    try {
      const st = statSync(path);

      // A link to a folder by its own time and where it leads: the folder's
      // time changes with what's made and removed in it
      const own = lstatSync(path);

      if (st.isDirectory() && own.isSymbolicLink()) {
        return `${own.mtimeMs}:link:${realpathSync.native(path)}`;
      }

      // A snapshot, say, by its content too, like its own-write check
      return stampIfWritten(path) ?? `${st.mtimeMs}:${st.size}`;
    } catch {
      return "missing";
    }
  };
  // Not a link to one, the run follows that one
  const isFolder = (path: string) => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  // The files in the test dir, what the last run used and `also`. Only
  // what's older than `before`, if given: after the first run, which started
  // before the watchers, what changed during it isn't known yet.
  // Every file a run started with, so a gone one stays known
  const everThere = new Set<string>();
  const snapshot = (also: string[], before?: number) => {
    // A test file the run found, by its path or its real path: esbuild
    // names a file in a linked test dir by the real one
    const found = new Set([...lastTestFiles].flatMap((f) => [f, realPath(f)]));
    const next = new Map<string, string>();
    const add = (path: string) => {
      const full = resolve(path);
      const stamp = stampOf(full);

      // Not a folder, like the watcher
      if (isEditorFile(full) || isFolder(full)) return;

      // Changed since: known, but like nothing it is now, so it's looked at.
      // So is a test file the run didn't find, moved in with its old time.
      // Gone stays gone, a file a test made and removed say.
      const testFile =
        isTestFileName(basename(full)) &&
        (found.has(full) || isSubpath(full, testDir));
      // A test file the run found and that's gone now was deleted during
      // it, unlike a temp file a test made, which it never found
      const changed =
        before !== undefined &&
        (stamp === "missing"
          ? testFile && found.has(full)
          : !(Number(stamp.split(":")[0]) < before) ||
            (testFile && !found.has(full)));

      next.set(full, changed ? "changed" : stamp);
    };
    const walk = (d: string) => {
      let entries;

      try {
        entries = readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const path = join(d, entry.name);

        // Like the watcher: not a dot folder, a dot file like .env is fine
        if (entry.isDirectory()) {
          if (!entry.name.startsWith(".") && entry.name !== "node_modules") {
            walk(path);
          }

          continue;
        }

        add(path);
      }
    };

    walk(testDir);
    // A build that failed doesn't say what it uses, the config's folder is
    // all known
    if (stopFallback) walk(configDir);
    for (const path of [...usedFiles(), ...also]) add(path);

    // Known and gone since, it stays known: put back, it's a change. Only
    // one there when a run started, not a test's temp file.
    for (const path of known.keys()) {
      if (!next.has(path) && everThere.has(path) && !existsSync(path)) {
        next.set(path, "missing");
      }
    }

    for (const [path, stamp] of next) {
      if (stamp !== "missing") everThere.add(path);
    }

    known = next;
  };
  // Like Vitest and Jest, a file reruns when it's part of the run: a test
  // file, one the last run used, the config or a snapshot. Another file in
  // the test dir only once a run saw it, a fixture a test reads say. One a
  // test makes and removes was never seen. While a build fails, what it
  // uses isn't known, anything under the config's folder is part of it.
  // In a dot folder or node_modules of the test dir, or of the config's
  // folder, which the watchers skip. A dot file like .env is fine.
  const isHidden = (path: string, dir = testDir) => {
    const rel = relative(resolve(dir), resolve(path));

    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;

    const parts = rel.split(sep);
    const folders = isDirectory(path) ? parts : parts.slice(0, -1);

    return folders.some(
      (part) => part.startsWith(".") || part === "node_modules",
    );
  };
  // By its path, a link in it may lead elsewhere
  const inTestDir = (path: string) => {
    const dir = resolve(testDir);
    const full = resolve(path);

    return full === dir || full.startsWith(dir + sep) || isSubpath(full, dir);
  };
  const counts = (path: string) => {
    const full = resolve(path);

    if (isEditorFile(full)) return false;

    // Gone: only if it was there for the last run. One a test made, used
    // and removed, a temp import say, wasn't.
    if (!existsSync(full)) {
      return (
        full.endsWith(".snap") ||
        basename(full) === "__snapshots__" ||
        // Not one already gone when the run started, a temp import say
        [
          ...[...known]
            .filter(([, stamp]) => stamp !== "missing")
            .map(([path]) => path),
          ...usedAtEnd,
        ].some((path) => path === full || path.startsWith(full + sep))
      );
    }

    return (
      known.has(full) ||
      // A new test file, or code a test may import, like Jest. A new data
      // file waits for a run to use it: a test's temp file isn't a change.
      (inTestDir(full) &&
        (isTestFileName(basename(full)) || CODE_FILE.test(full))) ||
      // A new link to a folder of tests, the run follows it
      (inTestDir(dirname(full)) &&
        stampOf(full).includes(":link:") &&
        changedUnder(full, 0).some((f) => isTestFileName(basename(f)))) ||
      full.endsWith(".snap") ||
      basename(full) === "__snapshots__" ||
      wasUsed(full, usedFiles()) ||
      // A folder with a known file in it, moved or deleted say
      [...known.keys()].some((path) => path.startsWith(full + sep)) ||
      // There when the run started, or there now: one a test made and
      // removed isn't
      (stopFallback !== null &&
        isSubpath(full, configDir) &&
        !isHidden(full, configDir) &&
        existsSync(full))
    );
  };
  // Like Jest, one as the last run started with is stale: an event that
  // came late, or one save reported twice
  const unchanged = (path: string) => {
    const full = resolve(path);
    const before = known.get(full);

    return before !== undefined && stampOf(full) === before;
  };
  // Not through a link, like the watcher and the snapshot: what a link to a
  // folder holds isn't known, it would always look new. The test dir itself
  // may be one.
  const isDirectory = (path: string) => {
    try {
      return resolve(path) === resolve(testDir)
        ? statSync(path).isDirectory()
        : lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  // An event can name a folder for a change in it
  const isChange = (path: string): boolean => {
    if (isHidden(path)) return false;

    const full = resolve(path);

    // A folder unrift wrote in, a snapshot's, is looked in all the same: a
    // file in it changed by hand is a change, its own write isn't
    if (!isDirectory(full)) {
      return !isOwnWrite(path) && !unchanged(full) && counts(full);
    }

    try {
      for (const name of readdirSync(full)) {
        const child = join(full, name);

        // Not a dot folder or node_modules, like the watcher
        if (
          (name.startsWith(".") || name === "node_modules") &&
          isDirectory(child)
        ) {
          continue;
        }

        // One that can't be read, a link to nothing say, isn't a change
        try {
          if (isChange(child)) return true;
        } catch {
          // The next one
        }
      }
    } catch {
      return false;
    }

    // Or a known file in it gone, in a folder in it say
    for (const path of known.keys()) {
      if (
        path.startsWith(full + sep) &&
        known.get(path) !== "missing" &&
        !existsSync(path)
      ) {
        return true;
      }
    }

    return false;
  };
  // A file is watched once a run used it: a save while the run went, before
  // its watcher started, sends no event, nor one while the OS starts a
  // watcher. Looked at again once they're up. What isn't known yet goes by
  // its mtime, a new import or test file. The file that started a run is
  // known from then, a clock ahead of this one can't start it again.
  const recheck = () => {
    if (running) return;

    const since = (path: string) =>
      !known.has(resolve(path)) && modifiedSince(path, runStart);
    // What the last run used and the test dir, not what an earlier run used
    const used = new Set(usedFiles().map((f) => resolve(f)));
    const candidates = [
      ...[...known]
        .filter(
          ([path, stamp]) =>
            used.has(path) ||
            isSubpath(path, testDir) ||
            // Saved during the first run: a fix to a build that failed, say
            stamp === "changed",
        )
        .map(([path]) => path),
      ...[...used].filter(since),
      // A new test file or snapshot, saved or moved in while the OS starts a
      // watcher. Moved, it keeps its old time: what the run didn't know
      ...changedUnder(testDir, 0).filter((path) => !known.has(resolve(path))),
      // A build that failed doesn't say what it uses, its whole folder is
      // watched
      ...(stopFallback ? changedUnder(configDir, runStart).filter(since) : []),
    ];
    const found = candidates.find(isChange);

    if (found) void rerun(found);
  };
  // One set at a time: each run's would add up, and a run that starts
  // another would double them
  let rechecks: ReturnType<typeof setTimeout>[] = [];
  const recheckSoon = () => {
    for (const timer of rechecks) clearTimeout(timer);
    rechecks = [100, 1000].map((ms) => setTimeout(recheck, ms).unref());
  };

  const rerun = async (
    filename: string,
    path = filename,
    again = true,
    checked = false,
  ) => {
    if (running) {
      changedDuring.set(path, filename);
      return;
    }

    if (!checked && !isChange(path)) {
      // A folder just made is reported before what's written into it, which
      // its new watcher can miss. Looked at once more.
      if (again && isDirectory(path)) {
        setTimeout(() => void rerun(filename, path, false), 200).unref();
      }

      return;
    }

    running = true;
    runStart = Date.now();
    for (const timer of rechecks) clearTimeout(timer);
    snapshot([path]);
    holdOpen(false);

    const shortFile = shortenPath(filename);
    console.log(
      `\n${colors.dim("─".repeat(Math.min(process.stdout.columns || 80, 80)))}`,
    );
    console.log(
      ` ${colors.dim("↺")} ${colors.dim(`${shortFile} changed - re-running…`)}\n`,
    );

    // Reset exit code so each run is evaluated independently
    process.exitCode = 0;

    let moved = false;

    try {
      startBundleRun();
      // -u is for the first run only. On every save it would overwrite a
      // mismatch saved mid-edit, or drop snapshots of a test being renamed.
      await runTestsCLI({ ...options, updateSnapshots: false });

      // An edit to the config (or a file it imports) can move the test dir
      const next = await resolveDirs(options);

      configDir = next.configDir;
      configPath = next.configPath;

      if (next.testDir !== testDir) {
        stop();
        testDir = next.testDir;
        stop = watchRecursive(testDir, rerun);
        moved = true;

        // What the run found there is known now. One saved since it started
        // isn't, so a recheck looks at it
        for (const path of changedUnder(testDir, 0)) {
          if (
            !known.has(resolve(path)) &&
            !isEditorFile(path) &&
            !modifiedSince(path, runStart)
          ) {
            known.set(resolve(path), stampOf(path));
          }
        }
      }
    } catch (err) {
      // A config that doesn't load, keep watching so the next save can fix it
      console.error(err);
      process.exitCode = 1;
    } finally {
      watchImports();
      usedAtEnd = new Set(
        usedFiles()
          .map((f) => resolve(f))
          .filter((f) => existsSync(f)),
      );
      holdOpen(true);
      running = false;
    }

    // Compared with how the run started: what came in with the change that
    // started it, the run saw
    const next = [...changedDuring].find(([path]) => isChange(path));

    changedDuring.clear();

    // Looked at just now, it may be gone by a second look
    if (next) return void rerun(next[1], next[0], true, true);

    if (moved) logWatching(testDir);
    else {
      console.log(
        ` ${colors.dim("↺")} ${colors.dim("Watching for changes…  Ctrl+C to quit")}\n`,
      );
    }

    recheckSoon();
  };

  let stop = watchRecursive(testDir, rerun);

  watchImports();
  usedAtEnd = new Set(
    usedFiles()
      .map((f) => resolve(f))
      .filter((f) => existsSync(f)),
  );
  snapshot([], firstStart);

  // Once it is: a pipe to stdout is written synchronously on Linux, a test
  // or script reading it could save a file before the watchers are set up
  logWatching(testDir);
  recheckSoon();

  // Keep process alive and clean up on exit
  process.on("SIGINT", () => {
    stop();
    stopFallback?.();
    imports.close();
    process.exit(0);
  });
}
