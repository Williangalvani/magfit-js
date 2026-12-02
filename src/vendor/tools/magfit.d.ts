// Types of the parts of magfit.js used from TypeScript

export type Vector = [number, number, number]

export interface Field {
  x: number[]
  y: number[]
  z: number[]
}

export type FitType = 'offsets' | 'scale' | 'iron'
// fitCalibration also takes 'auto', which fits each of AUTO_FIT_TYPES and returns the chosen one
export type FitTypeOrAuto = FitType | 'auto'
export type YawSource = 'mag' | 'att'

export interface Calibration {
  offsets: Vector
  diagonals: Vector
  offDiagonals: Vector
  scale: number
  motor: Vector
}

export interface RangeViolation {
  name: string
  value: number
  range: [number, number]
}

export interface FitFailure {
  ok: false
  message: string
}

export interface FitCandidate {
  fitType: FitType
  ok: boolean
  valid: boolean
  rmsError: number
  message: string | null
}

export interface FitSuccess {
  ok: true
  fitType: FitType
  valid: boolean
  violations: RangeViolation[]
  warnings: RangeViolation[]
  cal: Calibration
  rmsError: number
  numSamples: number
  coverage: number
  excitation: number
  iterations: number
  converged: boolean
  // Only for an 'auto' fit
  candidates?: FitCandidate[]
}

export type FitOutcome = FitFailure | FitSuccess

export interface CurrentCheck {
  usable: boolean
  reasons: string[]
  median: number
  // 5th and 95th percentiles
  low: number
  high: number
  // With the throttle, null if it can't be computed
  correlation: number | null
}

export interface FitSuitability {
  numSamples: number
  coverage: number
  excitation: number
  currentRange: number
  blockers: Record<FitType, string | null>
  motorBlocker: string | null
}

export interface OrientationResult {
  rotation: number
  rmsError: number
  cal: Calibration
}

export type OrientationCheck = {
  checked: false
  message: string
} | {
  checked: true
  orientation: number
  correct: boolean
  costRatio: number
  minCostRatio: number
  suggestion: number | null
  loggedRmsError: number
  results: OrientationResult[]
}

export interface CalibrationErrorResult {
  rms: number
  errors: number[]
  expected: Field
}

type Series = Vector | Field | null

export const FIT_TYPES: Record<FitTypeOrAuto, string>
export const AUTO_FIT_TYPES: FitType[]
export const AUTO_FIT_IMPROVEMENT: number
export const YAW_SOURCES: Record<YawSource, string>
export const PARAM_RANGES: Record<'offsets' | 'diagonals' | 'offDiagonals' | 'scale' | 'motor', [number, number]>
export const PARAM_WARNING_RANGES: Record<'scale', [number, number]>
export const MOT_COMP_CURRENT: number
export const MIN_IRON_EXCITATION: number
export const MIN_IRON_COVERAGE: number
export const NUM_BINS: number
export const ROTATIONS: Record<number, { name: string, euler?: Vector, matrix?: number[][] }>
export const CHECKED_ROTATIONS: number[]
export const ORIENTATION_COST_RATIO: number
export const INTERNAL_ORIENTATION_COST_RATIO: number

export function scaleValid(scale: number): boolean
export function identityCalibration(): Calibration
export function removeCalibration(field: Field, calibration: {
  offsets: Series
  motorOffsets: Series
  diagonals: Series
  offDiagonals: Series
  scale: number | number[] | null
}): Field | null
export function applyCalibration(raw: Field, cal: Calibration, current?: number[] | null): Field
export function interpolate(times: number[], values: number[], queryTimes: number[], period?: number | null): number[]
export function assessCurrent(input: {
  current: number[]
  throttle?: number[] | null
  armed?: boolean[] | null
}): CurrentCheck
export function expectedFromYaw(earthField: Vector, roll: number[], pitch: number[], yaw: number[]): Field
export function calibrationError(input: {
  corrected: Field
  roll: number[]
  pitch: number[]
  yaw: number[] | null
  earthField: Vector
  yawSource: YawSource
  bins?: number[] | null
}): CalibrationErrorResult
export function fieldBins(input: {
  raw: Field
  roll: number[]
  pitch: number[]
  yaw: number[] | null
  earthField: Vector
  yawSource?: YawSource
  maxSamples?: number
}): number[]
export function binWeights(bins: number[]): { weights: number[], coverage: number }
export function weightedRms(errors: number[], bins: number[]): number
export function fitSuitability(input: {
  raw: Field
  roll: number[]
  pitch: number[]
  yaw: number[] | null
  current?: number[] | null
  earthField: Vector
  yawSource?: YawSource
  maxSamples?: number
}): FitSuitability
export function fitCalibration(input: {
  raw: Field
  roll: number[]
  pitch: number[]
  yaw: number[] | null
  current?: number[] | null
  earthField: Vector
  fitType?: FitTypeOrAuto
  fitMotor?: boolean
  yawSource?: YawSource
  maxSamples?: number
  maxIterations?: number
  tolerance?: number
}): FitOutcome
export function rangeViolations(cal: Calibration): RangeViolation[]
export function rangeWarnings(cal: Calibration): RangeViolation[]
export function rotationName(rotation: number): string
export function reorientField(field: Field, from: number, to: number): Field | null
export function checkOrientation(input: {
  raw: Field
  roll: number[]
  pitch: number[]
  yaw: number[] | null
  earthField: Vector
  yawSource?: YawSource
  // The rotation the firmware applied: COMPASS_ORIENTx if external, AHRS_ORIENTATION if internal
  orientation: number
  minCostRatio?: number
  maxSamples?: number
  maxIterations?: number
  tolerance?: number
}): OrientationCheck
