import { readFile } from "node:fs/promises";
import { dirname, extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin } from "esbuild";

// A bundle is one file in a temp folder, so without this every file in it
// would get the bundle's __dirname, import.meta.url and require. esbuild's
// define only swaps a name the file doesn't declare itself.
export const FILE_GLOBALS = {
  __dirname: "__unrift_dirname",
  __filename: "__unrift_filename",
  "import.meta.dirname": "__unrift_dirname",
  "import.meta.filename": "__unrift_filename",
  "import.meta.url": "__unrift_url",
  require: "__unrift_require",
};

const USES = /\b(__dirname|__filename|require)\b|\bimport\.meta\b/;
// A hashbang and a "use strict" have to stay first
const PROLOGUE = /^(#![^\n]*\n)?(\s*(["'])use strict\3;?)?/;

/**
 * The file's source with its own values declared at the start of its first
 * line, after a hashbang or "use strict", so the other lines keep their
 * numbers.
 */
export function withFileGlobals(path: string, source: string): string {
  if (!USES.test(source)) return source;

  const decls = [
    `var __unrift_dirname = ${JSON.stringify(dirname(path))};`,
    `var __unrift_filename = ${JSON.stringify(path)};`,
    `var __unrift_url = ${JSON.stringify(pathToFileURL(path).href)};`,
  ];

  // A call, so bundling keeps it even when nothing uses it
  if (/\brequire\b/.test(source)) {
    decls.push(
      `var __unrift_require = process.getBuiltinModule("node:module").createRequire(${JSON.stringify(path)});`,
    );
  }

  const at = PROLOGUE.exec(source)?.[0].length ?? 0;

  return `${source.slice(0, at)}${decls.join(" ")}${source.slice(at)}`;
}

function loaderOf(path: string) {
  const ext = extname(path);

  if (ext === ".tsx") return "tsx" as const;
  if (ext === ".jsx") return "jsx" as const;
  if (/^\.[cm]?ts$/.test(ext)) return "ts" as const;

  return "js" as const;
}

/** Gives each file in the bundle its own globals, see `withFileGlobals`. */
export function fileGlobalsPlugin(): Plugin {
  return {
    name: "unrift-file-globals",
    setup(build) {
      build.onLoad(
        { filter: /\.[cm]?[jt]sx?$/, namespace: "file" },
        async (args) => ({
          contents: withFileGlobals(
            args.path,
            await readFile(args.path, "utf8"),
          ),
          loader: loaderOf(args.path),
        }),
      );
    },
  };
}
