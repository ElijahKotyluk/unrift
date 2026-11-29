import { transformSync } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { compileFunction } from "node:vm";

// By path and source
const detected = new Map<string, "module" | "commonjs">();

/**
 * ES module or CommonJS, the way Node tells for a file of the project: by
 * its extension, its package's type, or else CommonJS unless it only parses
 * as an ES module (import, export, import.meta, a top-level await).
 */
export function moduleFormat(path: string): "module" | "commonjs" {
  if (/\.m[jt]s$/.test(path)) return "module";
  if (/\.c[jt]s$/.test(path)) return "commonjs";

  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try {
      const type = JSON.parse(
        readFileSync(join(dir, "package.json"), "utf8"),
      ).type;

      if (type === "module") return "module";
      if (type === "commonjs") return "commonjs";
      break;
    } catch {
      if (dirname(dir) === dir) break;
    }
  }

  let source: string;

  try {
    source = readFileSync(path, "utf8");
  } catch {
    return "commonjs";
  }

  const key = createHash("sha256").update(`${path}\0${source}`).digest("hex");
  let format = detected.get(key);

  if (!format) {
    try {
      // For the Node it runs on: what V8 can't parse yet, decorators say,
      // is lowered, only module syntax is left to tell
      const js = transformSync(source, {
        loader: /\.ts$/.test(path) ? "ts" : "js",
        target: "node22",
      }).code;

      compileFunction(js, [
        "exports",
        "require",
        "module",
        "__filename",
        "__dirname",
      ]);
      format = "commonjs";
    } catch {
      format = "module";
    }

    detected.set(key, format);
  }

  return format;
}
