# Vendored UAVLogViewer code

Log summarizing and compass calibration fitting (MAGFit) from UAVLogViewer, used by the log-based compass calibration.
Only `src/libs/magfit/magfit.worker.ts` loads the parsers and `mavlink.js`, so they stay out of the main bundle.

- Repository: https://github.com/ArduPilot/UAVLogViewer, fork https://github.com/Williangalvani/UAVLogViewer
- Branch: `cursor/magfit-lsq-undo-cal-295a`
- Commit: `c42ce413e4af5d6860c72552283c73b42dcceb48`
- JsDataflashParser (UAVLogViewer submodule `src/tools/parsers/JsDataflashParser`):
  https://github.com/Williangalvani/JsDataflashParser at `d8967f6e4b4415492ea7d9b1adb1a6dc026f2b75`
- jspack 0.0.4 (npm `jspack`, a dependency of UAVLogViewer's `mavlink.js`)

## Files

| Here | Original |
| --- | --- |
| `tools/magfit.js` | UAVLogViewer `src/tools/magfit.js` |
| `tools/logSummary.js` | UAVLogViewer `src/tools/logSummary.js` |
| `tools/parsers/summarizeLog.js` | UAVLogViewer `src/tools/parsers/summarizeLog.js` |
| `tools/parsers/dataflashSummary.js` | UAVLogViewer `src/tools/parsers/dataflashSummary.js` |
| `tools/parsers/tlogSummary.js` | UAVLogViewer `src/tools/parsers/tlogSummary.js` |
| `tools/parsers/JsDataflashParser/parser.js` | JsDataflashParser `parser.js` |
| `tools/parsers/JsDataflashParser/LICENSE` | JsDataflashParser `LICENSE` |
| `mavextra/earthfield.js` | UAVLogViewer `src/mavextra/earthfield.js` |
| `mavextra/matrix3.js` | UAVLogViewer `src/mavextra/matrix3.js` |
| `mavextra/vector3.js` | UAVLogViewer `src/mavextra/vector3.js` |
| `libs/mavlink.js` | UAVLogViewer `src/libs/mavlink.js` |
| `third_party/jspack/jspack.js` | jspack 0.0.4 `jspack.js` |
| `third_party/jspack/LICENSE` | jspack 0.0.4 `LICENSE` |
| `LICENSE` | UAVLogViewer `LICENSE` |

Not vendored files are written for BlueOS:

- `shims/underscore.ts` and `shims/int64-buffer.ts`: the parts of the `underscore` and `int64-buffer` packages that
  `mavlink.js` uses, instead of adding them as dependencies.
- `*.d.ts`: types of the vendored modules used from TypeScript.

## Local modifications

- `/* eslint-disable */` added as the first line of every vendored `.js` file (`mavlink.js` already had one).
- `libs/mavlink.js`: the `require()` calls at the top replaced by imports, `underscore` and `int64-buffer` by the shims,
  `jspack` by the vendored copy and the unused `long` import removed. The `require('crypto')` calls of message signing
  are left as they are, signing is not used.
- `third_party/jspack/jspack.js`: `exports.jspack = new JSPack();` changed to `export const jspack = new JSPack();`.

`parser.js` registers a `message` listener on `self` for its own worker protocol (`parse`, `loadType` and `trimFile`
actions). It ignores the messages of `magfit.worker.ts`.

`buffer`, `events` and `util`, used by `mavlink.js`, are dependencies in `package.json`.

## License

UAVLogViewer and JsDataflashParser are GPLv3 (`LICENSE`, `tools/parsers/JsDataflashParser/LICENSE`), jspack is
BSD-3-Clause (`third_party/jspack/LICENSE`).
