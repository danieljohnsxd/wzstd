# wzstd

**Zstandard for every JavaScript runtime.** Compress and decompress zstd in
pure TypeScript, one-shot or streaming, in Cloudflare Workers, browsers, Deno,
Bun and Node. The decoder is ~6.5 KB gzipped and verifies checksums by
default; the encoder beats gzip on ratio. No WASM, no native bindings.

```bash
pnpm add wzstd
```

## Why wzstd

zstd compresses smaller than gzip and decodes faster, but outside modern Node
there is no built-in way to use it: `DecompressionStream` does not support
zstd, and Workers, Deno Deploy and edge functions have no native binding. The
existing options each give something up:

- **WASM builds** need a `.wasm` asset, async instantiation and a CSP that
  allows it.
- **fzstd** is decode-only, never checks the checksum (a flipped bit returns
  wrong bytes silently), and does little to stop hostile input.

wzstd is a plain ES module you import and call:

- **Encoder and decoder.** ~6.5 KB gzipped to decode, ~15 KB for both.
- **Smaller than gzip.** 4% smaller than `fflate` on Silesia and 27% smaller on
  the in-repo corpus, as fast or faster. Matches C `zstd -3` on ratio.
- **As fast as fzstd or faster, while verifying** the checksum of every frame.
- **Safe on untrusted input.** Output is capped at 32 MiB by default
  (configurable with `maxSize`), sized so a decompression bomb throws before a
  64 MiB Convex isolate or a 128 MB Worker runs out of memory. Oversized windows
  are rejected, and every byte flip and truncation of every test frame is
  checked to throw a `ZstdError`, never to return wrong bytes.
- **Reads what `zstd` writes** (levels −8 through 22, concatenated and skippable
  frames), and what it writes reads back in `zstd`, `node:zlib` and browsers.

## Streaming

Both directions stream, and memory is bounded by the window, not the input.

```ts
import { decompressStream } from "wzstd";
import { compressStream } from "wzstd/compress";

// Decode a .zst download as it arrives.
const res = await fetch("https://example.com/logs.ndjson.zst");
const lines = res.body!.pipeThrough(decompressStream()).pipeThrough(new TextDecoderStream());

// Compress a response on the fly.
return new Response(body.pipeThrough(compressStream()), {
  headers: { "Content-Encoding": "zstd" },
});
```

- `compressStream()` emits each 128 KiB block as soon as it fills; nothing
  waits for the end of the input.
- `decompressStream()` keeps a sliding window that grows only as data arrives,
  so a tiny frame that declares a huge window cannot reserve memory. On large
  inputs it runs as fast as one-shot decode.
- Without Web Streams, `Compress` and `Decompress` take chunks through `push()`
  and hand output to a callback.

## One-shot

```ts
import { decompress } from "wzstd";
import { compress } from "wzstd/compress";

const frame = compress(bytes);
const back = decompress(frame); // checksum verified, output capped at 32 MiB
```

| Import                   | Exports                                                                      |
| ------------------------ | ---------------------------------------------------------------------------- |
| `wzstd`                  | `decompress`, `Decompress`, `decompressStream`, `ZstdError`, `ZstdErrorCode` |
| `wzstd/decompress`       | the same, minus `decompressStream`                                           |
| `wzstd/decompressStream` | `decompressStream`, `ZstdError`, `ZstdErrorCode`                             |
| `wzstd/compress`         | `compress`, `Compress`, `compressStream`                                     |

The root is decode-only, so importing it never loads the encoder. There are no
levels: one tuned encoder with a 1 MiB window, inside HTTP's 8 MiB limit. Pass
`{ maxSize }` to change the output cap or `{ checksum: false }` to skip the
hash; every option is documented in the types.

## Benchmarks

Apple M3, Node 24, each library in its own process, on a
[Silesia](https://sun.aei.polsl.pl/~sdeor/index.php?page=silesia) subset.
Ratio is compressed ÷ original (lower is better); speeds are median MB/s.

| Library          |  Ratio | Encode | Decode | Checksum |
| ---------------- | -----: | -----: | -----: | -------- |
| **wzstd**        | 0.4054 |   17.3 |  111.8 | verified |
| fzstd (JS)       |      — |      — |   98.0 | ignored  |
| fflate gzip (JS) | 0.4227 |   16.5 |  129.8 | CRC32    |
| zrip (WASM)      |      — |      — |  546.1 | verified |
| `node:zlib` (C)  | 0.4079 |  111.6 |  424.2 | verified |

Native and WASM are 4–7× faster; use them where you can. Full tables and
method: [`docs/benchmarks.md`](docs/benchmarks.md).

## When to use something else

- **Node only?** `node:zlib` has native zstd from Node 22.15.
- **Static assets?** Precompress at build time with the `zstd` CLI.
- **`fetch` with `Content-Encoding: zstd`?** Browsers already decode it; wzstd
  is for the serving side and for `.zst` files.

## Development

```bash
pnpm install
pnpm build && pnpm check   # oxfmt, oxlint, tsc
pnpm test                  # differential against zrip, the zstd CLI and node:zlib
pnpm fuzz                  # seeded differential fuzzing against node:zlib
```

Conventions: [`AGENTS.md`](AGENTS.md). Security: [`SECURITY.md`](SECURITY.md).

## License

MIT. wzstd started as a fork of [fzstd](https://github.com/101arrowz/fzstd) by
Arjun Barrett, whose copyright notice stays in [`LICENSE`](LICENSE).
