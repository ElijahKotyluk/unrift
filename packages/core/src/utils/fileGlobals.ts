import { readFile } from "node:fs/promises";
import { dirname, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Plugin } from "esbuild";

import {
  lineStarts,
  readInlineSourceMap,
  removeFromSource,
} from "../coverage/sourcemap.js";

// A bundle is one file in a temp folder, so without this every file in it
// would get the bundle's __dirname, import.meta and require. esbuild's
// define only swaps a name the file doesn't declare itself. import.meta
// itself, destructured say, is an object of the file's own, like Vitest's.
export const FILE_GLOBALS = {
  __dirname: "__unrift_dirname",
  __filename: "__unrift_filename",
  "import.meta": "__unrift_meta",
  "import.meta.dirname": "__unrift_dirname",
  "import.meta.filename": "__unrift_filename",
  "import.meta.url": "__unrift_url",
  require: "__unrift_require",
};

/** At the top of the bundle, the bundle's own import.meta. */
export const BUNDLE_META = "const __unrift_bundle_meta = import.meta;";

const USES = /\b(__dirname|__filename|require)\b/;
// A hashbang and a "use strict" have to stay first
const PROLOGUE = /^(#![^\n]*\n)?(\s*(["'])use strict\3;?)?/;

/** What's put into the file at `path`, see `withFileGlobals`. */
function declarations(path: string, withRequire: boolean): string {
  const decls = [
    `var __unrift_dirname = ${JSON.stringify(dirname(path))};`,
    `var __unrift_filename = ${JSON.stringify(path)};`,
    `var __unrift_url = ${JSON.stringify(pathToFileURL(path).href)};`,
    // A relative resolve() from the file, not the bundle
    `var __unrift_meta = { ...__unrift_bundle_meta, url: __unrift_url, dirname: __unrift_dirname, filename: __unrift_filename, resolve: (s) => /^(\\.{1,2}(\\/|$)|\\/|file:)/.test(s) ? new URL(s, __unrift_url).href : __unrift_bundle_meta.resolve(s) };`,
  ];

  // A call, so bundling keeps it even when nothing uses it. The global
  // process, the file may declare its own.
  if (withRequire) {
    decls.push(
      `var __unrift_require = globalThis.process.getBuiltinModule("node:module").createRequire(${JSON.stringify(path)});`,
    );
  }

  // After a "use strict" with no semicolon, its line still ends there
  return `;${decls.join(" ")}`;
}

/**
 * The file's source with its own values declared at the start of its first
 * line, after a hashbang or "use strict", so the other lines keep their
 * numbers. `withoutFileGlobals` takes them out of the bundle's source map.
 */
export function withFileGlobals(path: string, source: string): string {
  // import.meta can have spaces and comments in it, import /* x */ .meta
  const meta = /\bimport\b/.test(source) && /\bmeta\b/.test(source);

  if (!meta && !USES.test(source)) return source;

  const at = PROLOGUE.exec(source)?.[0].length ?? 0;
  const decls = declarations(path, /\brequire\b/.test(source));

  return `${source.slice(0, at)}${decls}${source.slice(at)}`;
}

/**
 * The bundle with its source map back to each file as it is: inline
 * snapshots write a file only when it's what was bundled, and find their
 * spot by its columns. `outDir` is what the map's paths are relative to.
 */
export function withoutFileGlobals(code: string, outDir: string): string {
  const map = readInlineSourceMap(code) as
    | (ReturnType<typeof readInlineSourceMap> & {
        sourcesContent?: Array<string | null>;
      })
    | null;

  if (!map?.sourcesContent) return code;

  const base = pathToFileURL(`${outDir}/`);
  const contents = [...map.sourcesContent];
  let mappings = map.mappings;

  map.sources.forEach((name, i) => {
    const content = contents[i];

    if (!content?.includes(";var __unrift_dirname = ")) return;

    let path: string;

    try {
      path = fileURLToPath(new URL(name, base));
    } catch {
      return;
    }

    const decls = [true, false]
      .map((withRequire) => declarations(path, withRequire))
      .find((text) => content.includes(text));

    if (!decls) return;

    const at = content.indexOf(decls);
    const starts = lineStarts(content);
    let line = starts.length - 1;

    while (starts[line] > at) line--;

    contents[i] = content.slice(0, at) + content.slice(at + decls.length);
    mappings = removeFromSource(
      mappings,
      i,
      line,
      at - starts[line],
      decls.length,
    );
  });

  const mapped = { ...map, sourcesContent: contents, mappings };

  return code.replace(
    /base64,[A-Za-z0-9+/=]+\s*$/,
    `base64,${Buffer.from(JSON.stringify(mapped)).toString("base64")}\n`,
  );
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
