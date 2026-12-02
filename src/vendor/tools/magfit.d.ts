// Types of the parts of magfit.js used from TypeScript

export type Vector = [number, number, number]

export interface Field {
  x: number[]
  y: number[]
  z: number[]
}

export type FitType = 'offsets' | 'scale' | 'iron'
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

export interface FitSuccess {
  ok: true
  valid: boolean
  violations: RangeViolation[]
  cal: Calibration
  rmsError: number
  numSamples: number
  coverage: number
  excitation: number
  iterations: number
  converged: boolean
}

export type FitOutcome = FitFailure | FitSuccess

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

export const FIT_TYPES: Record<FitType, string>
export const YAW_SOURCES: Record<YawSource, string>
export const PARAM_RANGES: Record<'offsets' | 'diagonals' | 'offDiagonals' | 'scale' | 'motor', [number, number]>
export const MOT_COMP_CURRENT: number
export const MIN_IRON_EXCITATION: number
export const MIN_IRON_COVERAGE: number
export const NUM_BINS: number
export const ROTATIONS: Record<number, { name: string, euler?: Vector, matrix?: number[][] }>
export const CHECKED_ROTATIONS: number[]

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
  fitType?: FitType
  fitMotor?: boolean
  yawSource?: YawSource
  maxSamples?: number
  maxIterations?: number
  tolerance?: number
}): FitOutcome
export function rangeViolations(cal: Calibration): RangeViolation[]
export function rotationName(rotation: number): string
export function checkOrientation(input: {
  raw: Field
  roll: number[]
  pitch: number[]
  yaw: number[] | null
  earthField: Vector
  yawSource?: YawSource
  orientation: number
  external: boolean
  maxSamples?: number
  maxIterations?: number
  tolerance?: number
}): OrientationCheck
