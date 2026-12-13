export type RawSourceMap = {
  sources: string[];
  mappings: string;
};

/** One mapping: a spot in the generated code and where it came from. */
export type Mapping = {
  genLine: number;
  genColumn: number;
  source: number;
  line: number;
  column: number;
};

const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUE = new Map([...BASE64].map((c, i) => [c, i]));

/** Decodes the `mappings` of a v3 source map. Lines and columns are 0-based. */
export function decodeMappings(mappings: string): Mapping[] {
  const out: Mapping[] = [];
  let genLine = 0;
  let genColumn = 0;
  let source = 0;
  let line = 0;
  let column = 0;
  let i = 0;

  const readVlq = (): number => {
    let result = 0;
    let shift = 0;
    let digit: number;

    do {
      const value = BASE64_VALUE.get(mappings[i++]);

      if (value === undefined) throw new Error("Invalid source map mappings");

      digit = value;
      result += (digit & 31) * 2 ** shift;
      shift += 5;
    } while (digit & 32);

    return result & 1 ? -(result - 1) / 2 : result / 2;
  };

  while (i < mappings.length) {
    const c = mappings[i];

    if (c === ";") {
      genLine++;
      genColumn = 0;
      i++;
      continue;
    }

    if (c === ",") {
      i++;
      continue;
    }

    genColumn += readVlq();

    // A segment of 1 has no source, it's generated code
    if (i < mappings.length && mappings[i] !== "," && mappings[i] !== ";") {
      source += readVlq();
      line += readVlq();
      column += readVlq();

      // Name index, not needed
      if (i < mappings.length && mappings[i] !== "," && mappings[i] !== ";") {
        readVlq();
      }

      out.push({ genLine, genColumn, source, line, column });
    }
  }

  return out;
}

const INLINE_MAP_RE =
  /\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)\s*$/;

/** The inline source map at the end of `code`, if it has one. */
export function readInlineSourceMap(code: string): RawSourceMap | null {
  const match = INLINE_MAP_RE.exec(code);

  if (!match) return null;

  try {
    const map = JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));

    if (!Array.isArray(map.sources) || typeof map.mappings !== "string") {
      return null;
    }

    return map as RawSourceMap;
  } catch {
    return null;
  }
}

/** Offset where each line starts, so a line and column become an offset. */
export function lineStarts(code: string): number[] {
  const starts = [0];

  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) starts.push(i + 1);
  }

  return starts;
}

/**
 * Moves the mappings at or after a column of a generated line right, for
 * text put into the code after it was mapped.
 */
export function shiftColumns(
  mappings: string,
  shifts: ReadonlyArray<{ line: number; column: number; by: number }>,
): string {
  const lines = mappings.split(";");

  // The last on a line first, so the columns before it stay where they are
  const order = [...shifts].sort(
    (a, b) => a.line - b.line || b.column - a.column,
  );

  for (const { line, column, by } of order) {
    if (lines[line] === undefined) continue;

    const segments = lines[line].split(",");
    let at = 0;

    for (let s = 0; s < segments.length; s++) {
      if (!segments[s]) continue;

      const [value, end] = readOneVlq(segments[s]);

      at += value;

      // Columns are relative on a line, the first one moved moves the rest
      if (at >= column) {
        segments[s] = writeVlq(value + by) + segments[s].slice(end);
        break;
      }
    }

    lines[line] = segments.join(",");
  }

  return lines.join(";");
}

function readOneVlq(text: string): [number, number] {
  let result = 0;
  let shift = 0;
  let i = 0;
  let digit: number;

  do {
    const value = BASE64_VALUE.get(text[i++]);

    if (value === undefined) throw new Error("Invalid source map mappings");

    digit = value;
    result += (digit & 31) * 2 ** shift;
    shift += 5;
  } while (digit & 32);

  return [result & 1 ? -(result - 1) / 2 : result / 2, i];
}

function writeVlq(value: number): string {
  let rest = value < 0 ? -value * 2 + 1 : value * 2;
  let out = "";

  do {
    let digit = rest & 31;

    rest = Math.floor(rest / 32);

    if (rest > 0) digit |= 32;

    out += BASE64[digit];
  } while (rest > 0);

  return out;
}

/**
 * Takes out the first lines that only map to the start of the file:
 * esbuild's CommonJS exports, put above the code, aren't the file's. Their
 * segments hold no change of place, so the rest stays as it was.
 */
export function dropPrologue(mappings: string): string {
  const lines = mappings.split(";");

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;

    const own = lines[i]
      .split(",")
      .every((segment) => segment.slice(readOneVlq(segment)[1]) === "AAA");

    // The first that maps elsewhere is the code, and what follows
    if (!own) break;

    lines[i] = "";
  }

  return lines.join(";");
}
