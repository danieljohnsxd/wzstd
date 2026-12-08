import { defineConfig } from "tsdown";

// ESM-only ES2022 library for any runtime with typed arrays. The root entry is
// decode-only; the encoder lives on `wzstd/compress` so importing the decoder
// never evaluates the matcher.
export default defineConfig({
  entry: {
    index: "src/index.ts",
    compress: "src/compress/index.ts",
    decompress: "src/decompress.ts",
    decompressStream: "src/stream.ts",
  },
  platform: "neutral",
  target: "es2022",
  minify: true,
  dts: true,
  // Keeps package.json `exports` in step with `entry`.
  exports: true,
  // Lint the packed tarball on every build.
  publint: true,
});
