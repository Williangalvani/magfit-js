// Main thread safe: never imports the log parsers (fitData, httpReader, the vendored parser.js and mavlink.js).
// Those are in ./parse.
export { computeFit, fieldCheck, MAX_FIT_SAMPLES } from './fit'
export * from './fitNotes'
export * from './gate'
export * from './motorOutput'
export type { ParamChange } from './paramTimeline'
export { default as ParamTimeline } from './paramTimeline'
export * from './params'
export * from './selection'
export * from './types'
export * from './verdict'
export { earthFieldNED } from './vendor/mavextra/earthfield'
export type { CompassSuitability, GpsSummary, MagfitSummary } from './vendor/tools/logSummary'
export type {
  CalibrationErrorResult, FitCandidate, FitFailure, FitSuccess, FitSuitability, OrientationResult, Vector,
} from './vendor/tools/magfit'
export {
  assessCurrent, CHECKED_ROTATIONS, FIT_TYPES, MIN_IRON_COVERAGE, MIN_IRON_EXCITATION, MOT_COMP_CURRENT, NUM_BINS,
  PARAM_RANGES, PARAM_WARNING_RANGES, ROTATIONS, rotationName, YAW_SOURCES,
} from './vendor/tools/magfit'
