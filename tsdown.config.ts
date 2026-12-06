import { defineConfig } from "tsdown";

/**
 * Library build (Rolldown/tsdown — the lib piece of the Vite+ stack).
 * ESM-only ES2022 emit for multi-runtime consumers (Node, Workers, Convex, …).
 */
export default defineConfig({
  // Separate entries give physical isolation:
  // - index is the decode-only root (`import { decompress } from "wzstd"`)
  // - decompress / decompressStream are dedicated decode subpaths
  // - compress is the single encoder subpath (`compress`, `Compress`, `compressStream`)
  entry: {
    index: "src/index.ts",
    compress: "src/compress/index.ts",
    decompress: "src/decompress.ts",
    decompressStream: "src/stream.ts",
  },
  format: ["esm"],
  platform: "neutral",
  target: "es2022",
  outDir: "dist",
  clean: true,
  dts: true,
  // No sourcemaps: `files` ships only dist/, so maps would point at src/
  // files consumers never receive.
  sourcemap: false,
  minify: true,
  treeshake: true,
  // Per-entry pure library — no runtime deps to externalize.
  unbundle: false,
});
