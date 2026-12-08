# wzstd

Zstandard in pure TypeScript: a ~6.5 KB gzipped decoder, one tuned encoder
(~8.8 KB gzipped), streaming both ways, no native or WASM dependency, and
content checksums verified by default.

```bash
pnpm add wzstd
```

ESM only, ES2022. Runs anywhere typed arrays do: Node ≥ 22, Deno, Bun,
Cloudflare Workers, browsers.

## Use

```ts
import { decompress, decompressStream } from "wzstd";
import { compress, compressStream } from "wzstd/compress";

const frame = compress(data);
const bytes = decompress(frame); // checksum verified, output capped at 64 MiB

response.body?.pipeThrough(decompressStream());
readable.pipeThrough(compressStream());
```

| Import                   | Exports                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `wzstd`                  | `decompress`, `Decompress`, `decompressStream`, `ZstdError`, `ZstdErrorCode` |
| `wzstd/decompress`       | the same, minus `decompressStream`                                           |
| `wzstd/decompressStream` | `decompressStream`, `ZstdError`, `ZstdErrorCode`                             |
| `wzstd/compress`         | `compress`, `Compress`, `compressStream`                                     |

The root is decode-only, so importing it never loads the encoder. Options and
errors are documented in the type declarations.

## Defaults

- **Checksums on.** Only an explicit `{ checksum: false }` skips the hash;
  structural validation never turns off.
- **Output capped at 64 MiB** (`maxSize`). Use `Infinity` only for data you
  produced; a zstd frame can expand ~32,000×.
- **Windows above 128 MiB are rejected**, as libzstd does by default.
- **One encoder, no levels.** 1 MiB window, beats `fflate` gzip and matches
  C `zstd -3` on ratio. No dictionaries.

## Benchmarks

Apple M3, Node 24, each library in its own process. Ratio is compressed ÷
original on a [Silesia](https://sun.aei.polsl.pl/~sdeor/index.php?page=silesia)
subset (lower is better); speeds are median MB/s.

| Library          |  Ratio | Encode | Decode | Verifies checksum |
| ---------------- | -----: | -----: | -----: | ----------------- |
| **wzstd**        | 0.4054 |   17.3 |  111.8 | yes               |
| fzstd (JS)       |      — |      — |   98.0 | no                |
| fflate gzip (JS) | 0.4227 |   16.5 |  129.8 | CRC32             |
| zrip (WASM)      |      — |      — |  546.1 | yes               |
| `node:zlib` (C)  | 0.4079 |  111.6 |  424.2 | yes               |

Smaller than gzip and level-3 C zstd, faster than fzstd while verifying, and
far smaller than WASM (no `.wasm` asset or async init). Native is still 4–7×
faster. Full tables: [`docs/benchmarks.md`](docs/benchmarks.md).

## When not to use it

- **Node 22.15+ only?** Use `node:zlib`; native zstd is several times faster.
- **Static assets?** Precompress at build time with the `zstd` or `brotli` CLI.
- **`fetch` with `Content-Encoding: zstd`?** Browsers already decode it.

## Development

```bash
pnpm install
pnpm build && pnpm check   # oxfmt, oxlint, tsc
pnpm test                  # differential against zrip, the zstd CLI and node:zlib
```

Conventions: [`AGENTS.md`](AGENTS.md). Security: [`SECURITY.md`](SECURITY.md).

## License

MIT. wzstd started as a fork of [fzstd](https://github.com/101arrowz/fzstd) by
Arjun Barrett, whose copyright notice stays in [`LICENSE`](LICENSE).
