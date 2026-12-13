// What a TypeScript project imports a file by: .js for .ts, or no extension
const SWAP: Record<string, string> = {
  ".js": ".ts",
  ".mjs": ".mts",
  ".cjs": ".cts",
};
const TRY = [".ts", ".mts", ".cts", ".js", "/index.ts", "/index.js"];

/**
 * The names to try, in order, for a relative import from a TypeScript file
 * that Node can't find as written. The bundle finds these too.
 */
export function tsSpecifiers(specifier: string): string[] {
  const ext = /\.[cm]?js$/.exec(specifier)?.[0];

  return ext
    ? [specifier.slice(0, -ext.length) + SWAP[ext]]
    : TRY.map((t) => specifier + t);
}
