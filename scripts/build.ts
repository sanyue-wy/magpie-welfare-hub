const result = await Bun.build({
  entrypoints: ["src/service/index.ts"],
  outdir: "dist",
  target: "bun",
  format: "esm",
  naming: "plugin.js",
  sourcemap: "none",
  minify: false,
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`built dist/plugin.js (${result.outputs.length} output)`);
