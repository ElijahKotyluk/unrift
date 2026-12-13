import { it, expect, mock } from "@unrift/core";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { where } from "../fixtures/globals/where";
import { seen } from "../fixtures/globals/mocked";
import { meta } from "../fixtures/globals/meta";
import { spaced } from "../fixtures/globals/spaced";

// Runs before the imports, still as this file
mock.module("../fixtures/globals/mocked", () => ({
  seen: [__dirname, require("../fixtures/globals/data.cjs")],
}));

// A bundled test is one file in a temp folder. Each file in it, the test and
// what it imports, still sees its own path. cwd is packages/core.
it("gives each bundled file its own __dirname, import.meta and require", () => {
  const here = join(process.cwd(), "test/internal/test");
  const fixtures = join(process.cwd(), "test/internal/fixtures/globals");

  expect([
    __dirname,
    __filename,
    import.meta.dirname,
    import.meta.url,
    require.resolve("../fixtures/globals/data.cjs"),
  ]).toEqual([
    here,
    join(here, "globals.spec.ts"),
    here,
    pathToFileURL(join(here, "globals.spec.ts")).href,
    join(fixtures, "data.cjs"),
  ]);
  expect(where()).toEqual({
    dirname: fixtures,
    url: pathToFileURL(join(fixtures, "where.ts")).href,
    data: { v: 1 },
  });
  expect(seen).toEqual([here, { v: 1 }]);
  // import.meta itself is the file's too, and so with a comment in it
  expect([meta, spaced]).toEqual([
    {
      url: pathToFileURL(join(fixtures, "meta.ts")).href,
      dirname: fixtures,
      filename: join(fixtures, "meta.ts"),
      resolved: pathToFileURL(join(fixtures, "data.cjs")).href,
      parent: pathToFileURL(join(fixtures, "..", "/")).href,
    },
    pathToFileURL(join(fixtures, "spaced.ts")).href,
  ]);
});
