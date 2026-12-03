import type { LogSummary, SummaryLocation } from './vendor/tools/logSummary'
import type {
  Calibration, CurrentCheck, Field, FitOutcome, FitType, FitTypeOrAuto, OrientationCheck, RangeViolation, YawSource,
} from './vendor/tools/magfit'

export type {
  Calibration, CurrentCheck, Field, FitOutcome, FitType, FitTypeOrAuto, LogSummary, OrientationCheck, RangeViolation,
  SummaryLocation, YawSource,
}

export type LogKind = 'dataflash' | 'tlog'

export interface LogFile {
  path: string
  name: string
  folder: string
  kind: LogKind
  size: number
  // Unix time in ms
  modified: number
}

export interface FitOptions {
  // Requested, 'scale' fits offsets too and picks one of them as the vendored 'auto' fit does. In a CompassFit, the
  // fit that was picked.
  fitType: FitType
  fitMotor: boolean
  yawSource: YawSource
}

export interface CompassSamples {
  // Message the samples come from, e.g. MAG[0] or RAW_IMU
  name: string
  // Compass number, the param set it uses (COMPASS_OFS_X is 1, COMPASS_OFS2_X is 2)
  instance: number
  time: number[]
  field: Field
  // Offsets and motor compensation the firmware applied, as logged in MAG.OfsX and MAG.MOX
  offsets: Field | null
  motor: Field | null
}

// Servo outputs (PWM) by output number (SERVOn), only the outputs that were ever non-zero
export interface FitOutputs {
  name: 'RCOU' | 'SERVO_OUTPUT_RAW'
  time: number[]
  channels: Record<number, number[]>
}

// Arming changes
export interface FitArming {
  time: number[]
  armed: boolean[]
}

export interface FitLog {
  kind: LogKind
  compasses: CompassSamples[]
  attitude: { time: number[], roll: number[], pitch: number[], yaw: number[] } | null
  battery: { name: string, time: number[], current: number[] } | null
  outputs: FitOutputs | null
  arming: FitArming | null
  params: [number, string, number][]
}

export interface OrientationParams {
  orientationName: string
  // COMPASS_EXTERNx (COMPASS_EXTERNAL for the first compass)
  externalName: string
  orientation: number
  external: boolean
  // The rotation the firmware applied, set by rotationParam: COMPASS_ORIENTx if external, AHRS_ORIENTATION (the
  // board) if internal
  rotation: number
  rotationParam: string
}

// few-samples: fewer than MIN_HOLDOUT_SAMPLES test samples, low-coverage: they cover less than MIN_HOLDOUT_COVERAGE
// of the orientations
export type HoldoutError = 'no-data' | 'no-split' | 'fit-failed' | 'few-samples' | 'low-coverage'

// Error of a fit on the first part of the log (GATE.splitFraction) on the rest of it, the same metric as
// CompassFit.before and after
export interface Holdout {
  before: number | null
  after: number | null
  error: HoldoutError | null
  // Why the fit failed, for 'fit-failed'
  message: string | null
}

export type IronMethod = 'unconstrained' | 'bounded'

// The checks of the iron gate (gate.ts), offsets in mGauss
export type GateCheck = {
  name: 'fit'
  passed: false
  message: string
} | {
  name: 'range'
  passed: boolean
  // of the unconstrained fit, bounded is whether the bounded fit is used instead
  violations: RangeViolation[]
  bounded: boolean
} | {
  name: 'bounded'
  passed: boolean
  unconstrainedAfter: number | null
  boundedAfter: number | null
  ratio: number | null
  atBounds: string[]
  // Why the bounded fit failed
  message: string | null
} | {
  name: 'split'
  passed: boolean
  error: 'no-split' | 'fit-failed' | null
  message: string | null
} | {
  name: 'stability'
  passed: boolean
  offsetChange: number
  ironChange: number
} | {
  name: 'holdout'
  passed: boolean
  before: number | null
  after: number | null
  gain: number | null
  error: HoldoutError | null
}

export interface IronAssessment {
  // Fit the checks are for, null if the unconstrained iron fit failed
  method: IronMethod | null
  checks: GateCheck[]
  passed: boolean
  autoPicked: boolean
  levelOnly: boolean
  // Stability and hold-out checks of the unconstrained fit when it is out of range, null otherwise
  violatorChecks: GateCheck[] | null
}

export type AlternativeKind = 'iron' | 'unconstrained-iron' | 'fallback'

// Median field strength and inclination of the samples corrected with the fit against the earth field at the fit
// location. Not of the logged calibration, whose field measures that calibration's error rather than the location.
export interface FieldCheck {
  // median field strength over the earth field strength
  strengthRatio: number
  // median inclination minus the earth field inclination, degrees
  inclinationErrorDeg: number
}

export interface CompassAlternative {
  kind: AlternativeKind
  options: FitOptions
  fit: FitOutcome
  before: number | null
  after: number | null
  holdout: Holdout
  fieldCheck: FieldCheck | null
  // Only used if chosen, the one that isn't is the automatic pick
  optIn: boolean
  warning: 'out-of-range' | 'level-only' | null
}

export interface LevelOnly {
  level: boolean
  reason: 'vehicle' | 'tilt' | null
  vehicle: string | null
  // Degrees, null without enough attitude samples
  tiltSpread: number | null
}

export interface CompassFit {
  name: string
  instance: number
  // The automatic pick, or the chosen alternative after applyFitChoices()
  options: FitOptions
  fit: FitOutcome
  // Bin weighted RMS error (mGauss) of the logged and fitted field on the samples where both are valid
  before: number | null
  after: number | null
  holdout: Holdout
  // null if there were no valid samples or the fit (when it is used) failed
  fieldCheck: FieldCheck | null
  // Only for iron fits
  iron: IronAssessment | null
  // Fits to choose from, including the automatic pick, empty if there is no choice
  alternatives: CompassAlternative[]
  // Calibration params in the log, at its end
  logCalibration: Calibration
  orientation: OrientationParams | null
  orientationCheck: OrientationCheck
  // Whether the motor compensation the firmware applied could be removed from the logged field
  motorRemoved: boolean
  // Calibration params that changed during the log
  changedParams: string[]
  error: string | null
  // Fitted on the raw field rotated as the firmware would with the suggested orientation (orientationCheck), null
  // without a suggestion
  reoriented: ReorientedFit | null
}

// The fit of a compass, picked as CompassFit's
export type CompassPick = Pick<
  CompassFit, 'options' | 'fit' | 'before' | 'after' | 'holdout' | 'fieldCheck' | 'iron' | 'alternatives'
>

export interface ReorientedFit extends CompassPick {
  // the suggested orientation, the rotation the fit is for
  rotation: number
}

// For a compass with a suggested orientation: keep the logged one and apply the fit for it, or change to the
// suggestion and apply the fit for that
export type OrientationChoice = 'keep' | 'change'

export interface LatLon {
  lat: number
  lon: number
}

// Messages of magfit.worker.ts, the protocol of UAVLogViewer's
// src/tools/parsers/logsummary.worker.js for logs read over HTTP, plus fitting
export type WorkerRequest = {
  action: 'summarize'
  id: number
  url: string
  name: string
  size: number
  fallbackLocation: LatLon | null
} | {
  action: 'fit'
  id: number
  url: string
  path: string
  size: number
  kind: LogKind
  // identifies the log contents, the last read log is kept for refits
  key: string
  location: SummaryLocation
  options: FitOptions
  // Of the log's summary, otherwise the autopilot's
  vehicle: string | null
} | {
  action: 'cancel'
  id: number
} | {
  // drops the log kept for refits
  action: 'release'
}

export type WorkerResponse = { id: number, progress: number }
  // A fit's log is read, computeFit starts and no longer sees a cancel message
  | { id: number, computing: true }
  | { id: number, summary: LogSummary }
  | { id: number, fit: FitResult }
  | { id: number, error: string }
  | { id: number, cancelled: true }

// assessCurrent() of the vendored magfit on the battery current, name: its source
export interface BatteryCurrentCheck extends CurrentCheck {
  name: string
  // The sensor reads wrong. Otherwise an unusable current only means the log can't calibrate motor compensation.
  fault: boolean
}

export interface FitResult {
  path: string
  kind: LogKind
  location: SummaryLocation
  earthField: [number, number, number]
  compasses: CompassFit[]
  // COMPASS_* and AHRS_ORIENTATION values at the end of the log
  logParams: Record<string, number>
  hasParams: boolean
  currentSource: string | null
  // null without a battery current. If it is not usable, no compass fits motor compensation. If it is a fault,
  // motor compensation is turned off when applying.
  currentCheck: BatteryCurrentCheck | null
  levelOnly: LevelOnly
}
