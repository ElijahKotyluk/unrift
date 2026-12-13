export const where = () => ({
  dirname: __dirname,
  url: import.meta.url,
  data: require("./data.cjs"),
});
