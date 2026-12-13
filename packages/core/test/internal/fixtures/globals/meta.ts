const { url, dirname } = import.meta;
const own = import.meta;

export const meta = {
  url,
  dirname,
  filename: own.filename,
  resolved: import.meta.resolve("./data.cjs"),
  parent: import.meta.resolve(".."),
};
