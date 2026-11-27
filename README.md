[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Azizghandos/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Azizghandos/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

An entry for the [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty on [make.fun](https://make.fun).

# PNG Squeeze — lossless PNG re-compressor

A single-file Node 22 program (`main.ts`, Node built-ins only, no network)
that losslessly re-encodes each 1280×720 RGBA screenshot as the smallest
valid PNG it can produce. Built for the make.fun competition
`png-squeeze-01-run-20261127`.

## How it works

1. **Decode** the input PNG with `zlib.inflateSync` and unfilter the
   scanlines to RGBA.
2. **Colour-type reduction.** For each image it builds every applicable
   form and keeps the smallest: palette (≤ 256 colours, with `tRNS` for
   alpha), grey, grey+alpha, RGB, RGBA. Palette entries are tried in both
   count order and luminance order.
3. **Per-scanline filter choice.** For each form it tries fixed None,
   fixed Paeth, a minimum-sum-of-absolute-differences choice, a
   two-filter (None/Paeth) per-row choice, an entropy-cost choice, and a
   brute-force per-row choice scored with a real zlib level-4/9 encode.
   Candidates are screened with zlib level 6; the winner is finished with
   the custom DEFLATE encoder below.
4. **Custom DEFLATE encoder** (the main differentiator vs zlib level 9):
   - Hash-chain LZ77 match search (3-byte hash, 32 KiB window) that
     tracks **two** matches per position — the longest match and the best
     match at distance ≤ 48. The optimal parse tries both, because a
     slightly shorter match at a much cheaper distance often wins.
   - Shortest-path optimal parsing (dynamic programming) over all
     length/distance options, refined over 2 passes with a
     Laplace-smoothed cost model so unused symbols are never treated as
     free.
   - Per-block dynamic Huffman trees (length-limited to 15 bits), with
     fixed-Huffman and stored-block fallbacks; the smallest block wins.
     Blocks are 256 KiB and the match history is carried across block
     boundaries, so matches can reference the previous block.
5. **Deterministic.** No clock, randomness, or environment input anywhere;
   all budgets are fixed iteration counts, so two runs produce
   byte-identical output.

## Practice results (kit practice set, i001–i008)

| instance | bytes | points |
|----------|------:|-------:|
| i001 | 12,280 | 729,000 |
| i002 | 50,550 | 721,303 |
| i003 | 98,836 | 722,624 |
| i004 | 99,463 | 733,367 |
| i005 | 16,867 | 731,003 |
| i006 | 170,218 | 720,910 |
| i007 | 60,308 | 707,906 |
| i008 | 24,102 | 733,929 |
| **total** | **532,624** | **725,005** |

- House baseline (`baselines/fixed-paeth`): **420,399** — this entry beats it
  by ~305,000 points.
- Reference (zopflipng, 15 iterations): ~778,600.
- All 8 outputs verified pixel-exact (including fully-transparent pixels)
  with the kit's own decoder; `passed: 1`.
- Runtime: ~36 s wall for all 8 images locally (limit 60 s on 1 CPU).
- Determinism: two runs produce byte-identical output (verified with `diff -r`).

## Usage

```
node main.ts
```

Reads `/input/<id>/image.png` for `i001`–`i008` (from
`MAKEFUN_INPUT_DIR` when set) and writes `/output/<id>/image.png`
(`MAKEFUN_OUTPUT_DIR` when set). Output is bit depth 8, non-interlaced,
colour types 0/2/3/4/6, only `IHDR`/`PLTE`/`tRNS`/`IDAT`/`IEND` chunks,
one zlib stream.

## License

MIT — see `LICENSE`.
