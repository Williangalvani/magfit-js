# @bluerobotics/magfit

MAGFit compass calibration from ArduPilot logs (dataflash `.bin` and MAVLink `.tlog`), in TypeScript for the
browser:

- **Log summary**: reads a log in chunks and reports its duration, vehicle, GPS location and, for each compass,
  which calibrations its data allows (offsets, scale, iron, motor compensation) and how well the attitudes cover
  the orientations.
- **Fit**: extracts the compass, attitude, battery current, servo output and param data of a log and fits the
  calibration, after removing the calibration and motor compensation the firmware applied. It checks the battery
  current and the compass orientations and reports the error before and after.
- **Gating**: a hold-out split, stability and range checks decide whether an iron fit can be trusted, otherwise
  the fit falls back to scale or offsets. A bounded iron fit is tried when the unconstrained one is out of range.
- **Verdict**: whether each compass's fit is worth applying (`ready`, `needs-data` or `failed`, with a reason),
  judged on the hold-out error against the logged calibration and the field against the earth field at the
  location.

It is used by BlueOS's log-based compass calibration. The UI text, the param writes and the log listing stay in the
application. This package has no UI and no translations, and doesn't access storage or the vehicle.

## Install

Install it from a release tarball, built by `bun pm pack` (see CI):

```json
{
  "dependencies": {
    "@bluerobotics/magfit": "https://github.com/Williangalvani/magfit-js/releases/download/v0.1.0/bluerobotics-magfit-0.1.0.tgz"
  }
}
```

A git dependency doesn't work: `dist/` isn't committed, and package managers don't run `prepare` scripts of
dependencies by default (bun only for `trustedDependencies`), so the package has none.

### Bundlers only

The package is ESM with extensionless relative imports (`./fit`, `./vendor/mavextra/matrix3`), and the vendored
`parser.js` registers a `message` listener on `self` when it is imported. Use it through a bundler or a runtime that
resolves extensionless imports: vite, webpack and bun work. Plain Node ESM doesn't (`ERR_MODULE_NOT_FOUND`, and
`self` is undefined).

## Entry points

| Import | Contents | Where |
| --- | --- | --- |
| `@bluerobotics/magfit` | `computeFit`, the gate, verdict, selection, params and motor output helpers, `ParamTimeline`, `earthFieldNED`, re-exports of the vendored `magfit.js` (`rotationName`, `assessCurrent`, `MOT_COMP_CURRENT`, `NUM_BINS`, ...) and all types | Anywhere, including the main thread |
| `@bluerobotics/magfit/parse` | `summarizeLog`, `blobReader`, `isTlogName`, `extractFitLog`, `httpRangeReader`, `rangeTimeout`, `RANGE_TIMEOUT_MS`, `RANGE_TIMEOUT_MS_PER_MIB`, `LogReader`, `SummarizeOptions` | A worker |

They are split so that the log parsers stay out of the main thread: `./parse` pulls in the vendored
`parser.js` (with its `self` listener) and the 20k line `mavlink.js`, the main entry never does. Only `parser.js`
is listed in `sideEffects`. In bun, importing `./parse` on the main thread keeps the process alive because of the
`self` listener, so call `process.exit()` in scripts.

## Usage

Logs are read through a `LogReader`, `{ size, read(start, end): Promise<ArrayBuffer> }`. `blobReader(file)` reads a
`Blob` or `File`, `httpRangeReader(url, size)` reads over HTTP Range requests:

```ts
// worker.ts
import { computeFit, defaultFitOptions, partialFitOptions, type FitResult } from '@bluerobotics/magfit'
import { extractFitLog, httpRangeReader, isTlogName, summarizeLog, type LogReader } from '@bluerobotics/magfit/parse'

async function calibrate(reader: LogReader, name: string): Promise<FitResult | null> {
  const summary = await summarizeLog(reader, name, { fallbackLocation: null })
  if (summary === null || summary.location === null) {
    return null
  }
  // iron if the log allows it, otherwise offsets or scale
  const options = defaultFitOptions(summary) ?? partialFitOptions(summary)
  const log = await extractFitLog(reader, isTlogName(name) ? 'tlog' : 'dataflash')
  if (options === null || log === null) {
    return null
  }
  return computeFit(name, log, summary.location, options, summary.vehicle)
}

const result = await calibrate(httpRangeReader('/logs/00000042.BIN', 12_345_678), '00000042.BIN')
```

On the main thread, judge the result the worker posted:

```ts
import {
  applyFitChoices, applyOrientationChoices, compassVerdict, type FitResult,
} from '@bluerobotics/magfit'

function verdicts(result: FitResult) {
  // the automatic fit picks and the suggested orientations
  const shown = applyOrientationChoices(applyFitChoices(result, {}), {})
  return shown.compasses.map((compass) => ({ name: compass.name, ...compassVerdict(compass) }))
}
```

`logScore` and `bestLog` rank summarized logs by the fits they allow, as UAVLogViewer's log browser does.
`SUMMARY_VERSION` changes whenever the summaries do, so cached summaries can be keyed by it.

Messages such as fit failures (`FitOutcome.message`), current check reasons and range warnings are English strings.
Applications that translate them match on them, so treat changes to them as breaking.

## Development

```sh
bun install
bun run type-check   # tsc --noEmit
bun test             # src/tests, including a real boat log in src/tests/fixtures
bun run build        # tsc into dist/, then scripts/copy-vendor.ts copies the vendored .js and .d.ts files
bun pm pack          # builds (prepack) and writes bluerobotics-magfit-<version>.tgz
```

The test fixture isn't shipped in the package.

## Provenance

- `src/vendor/`: log summarizing and MAGFit code from UAVLogViewer, [Williangalvani/UAVLogViewer](https://github.com/Williangalvani/UAVLogViewer)
  branch `cursor/magfit-lsq-undo-cal-295a` at `45bf1e670561efe886b19f921bc3a445e69d1315` (a fork of
  [ArduPilot/UAVLogViewer](https://github.com/ArduPilot/UAVLogViewer)), with JsDataflashParser at
  `d8967f6e4b4415492ea7d9b1adb1a6dc026f2b75` and jspack 0.0.4. See `src/vendor/README.md` for the file list and
  the local modifications.
- `src/*.ts`: the TypeScript layer (fit pipeline, gate, verdict, selection, log extraction), extracted from BlueOS
  [PR #4935](https://github.com/bluerobotics/BlueOS/pull/4935). `fit.ts` ports the fit of UAVLogViewer's
  `MagFitTool.vue`.

## License

GPL-3.0-only (`LICENSE`). UAVLogViewer and JsDataflashParser are GPLv3, their license files are kept in
`src/vendor/LICENSE` and `src/vendor/tools/parsers/JsDataflashParser/LICENSE`. jspack is BSD-3-Clause
(`src/vendor/third_party/jspack/LICENSE`). The build copies these license files into `dist/vendor/` next to the code
they cover.
