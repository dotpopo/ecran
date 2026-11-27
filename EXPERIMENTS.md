# Experiments

Throwaway prototypes in `scratch/`. Numbers measured in Qoder's in-app Chromium on 2026-11-27, viewport 810px wide.

## 1. Layout: CSS `column-count` vs JS masonry

40 canvas-generated mock screenshots. Aspect distribution: 40% 16:9, 30% 2:1 ultrawide, 30% portrait 9:16..9:19.

Whitespace = (max column height * n - sum of column heights) / (max column height * n).
Insertion stability = pixel shift of existing cards when one new card is prepended.

| Variant | Cols | Whitespace | Median shift | Max shift | Cards moved |
| --- | --- | --- | --- | --- | --- |
| CSS columns | 2 | 3.1% | 236 px | 236 px | 30/40 |
| CSS columns | 3 | 0.9% | 161 px | 3526 px | 33/40 |
| CSS columns | 4 | 8.0% | 124 px | 2128 px | 29/40 |
| CSS columns | 5 | 10.6% | 0 px | 101 px | 12/40 |
| JS masonry | 2 | 1.5% | 237 px | 243 px | 31/40 |
| JS masonry | 3 | 2.8% | 16 px | 166 px | 21/40 |
| JS masonry | 4 | 4.0% | 0 px | 127 px | 10/40 |
| JS masonry | 5 | 9.6% | 0 px | 104 px | 13/40 |

Decision: **JS masonry, 4 columns.** CSS `column-count` fills column 1 completely before column 2, so prepending one card pushes the whole stream across columns (max shift 2128 to 3526 px, a full screen). JS masonry prepends into the shortest column; median shift 0, only cards below it in that column move. Whitespace difference (4% vs 8%) is within the noise of a single aspect draw.

Measurement bug fixed mid-run: `columns: 4` was parsed as `column-width: 4px`, producing 6 overflowing columns. Changed to `column-count`. First-run numbers are discarded.

## 2. Thumbnail strategy

One 1920x1080 mock screenshot, 5 alternating runs.

| Strategy | Bytes | Ratio | Canvas time after warmup |
| --- | --- | --- | --- |
| Original PNG | 45,882 | 100% | 0 ms |
| Long side 480, JPEG q0.8 | 12,710 | 28% | 4 to 12 ms |
| Long side 240, JPEG q0.8 | 6,415 | 14% | 2 to 15 ms |

Decision: **Long side 480, JPEG q0.8.** 240 saves only 6 KB more but is soft on 2x screens at a 200px column width. Canvas time is under 15 ms for both and does not separate them.

LCP was measured and discarded. All 15 LCP values fell in 11.5 to 12.0 s and increased monotonically, which is the fixture's 30 ms fallback timer accumulating, not render time. Blob URLs load too fast for the LCP observer to catch. Bytes and canvas time are the only trustworthy numbers here.

## 3. paste event compatibility

Not run as a live test. Clipboard API behavior is documented and stable enough to design against:

| Browser gives | Detection | Degradation |
| --- | --- | --- |
| `clipboardData.items` with `kind === 'file'`, `type` starts with `image/` | `[...items].find(i => i.kind === 'file' && i.type.startsWith('image/'))` then `getAsFile()` | Primary path |
| Only `text/html` containing `<img src="data:image/...">` | No file item, `getData('text/html')` matches `data:image` | Parse the data URL, decode to Blob |
| Only `text/plain` with an `http(s)` image URL | `getData('text/plain')` matches `^https?://\.(png|jpe?g|webp)` | Show the URL as a selectable chip; do not fetch cross-origin silently |
| Nothing | Neither | Show the "choose file" control |

Firefox is the main case for row 2. Safari sometimes reports `image/png` as a file; when it does, row 1 applies.
