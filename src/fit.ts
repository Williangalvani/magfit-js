// The fit of UAVLogViewer's MagFitTool widget (MagFitTool.vue at the vendored
// commit) on the data of a FitLog: the logged calibration is removed from the
// logged field to get the raw field, which is fitted, and the result compared
// with the logged field and checked for a wrong compass orientation. A compass
// whose orientation looks wrong is fitted again for the suggested one. Every
// fit is also fitted on the first part of the log and checked on the rest, and
// an iron fit is only picked if it passes the checks of gate.ts.
import { fitBoundedIron } from './boundedFit'
import {
  boundedCheck, holdoutCheck, holdoutCoverage, levelOnly, MIN_HOLDOUT_COVERAGE, MIN_HOLDOUT_SAMPLES, splitIndex,
  splitTime, stabilityCheck,
} from './gate'
import { armedAt, throttleSeries } from './motorOutput'
import {
  AXES, calibrationFromParams, compassParamName, externalParamName, isNewParamFormat, orientParamName,
} from './params'
import ParamTimeline from './paramTimeline'
import type {
  AlternativeKind, BatteryCurrentCheck, Calibration, CompassAlternative, CompassFit, CompassPick, CompassSamples, Field,
  FieldCheck, FitLog, FitOptions, FitOutcome, FitResult, FitType, GateCheck, Holdout, HoldoutError, IronAssessment,
  OrientationCheck, OrientationParams, ReorientedFit, SummaryLocation, YawSource,
} from './types'
import { earthFieldNED } from './vendor/mavextra/earthfield'
import {
  applyCalibration, assessCurrent, AUTO_FIT_IMPROVEMENT, calibrationError, checkOrientation, fieldBins,
  fitCalibration, INTERNAL_ORIENTATION_COST_RATIO, interpolate, MOT_COMP_CURRENT, ORIENTATION_COST_RATIO,
  removeCalibration, reorientField, weightedRms,
} from './vendor/tools/magfit'

// Same as MagFitTool
export const MAX_FIT_SAMPLES = 4000

const RAD_TO_DEG = 180 / Math.PI

type Vector = [number, number, number]

interface CompassInput {
  time: number[]
  logged: Field
  raw: Field | null
  current: number[] | null
  roll: number[]
  pitch: number[]
  yaw: number[]
  motorRemoved: boolean
}

class LogParams {
  readonly timeline: ParamTimeline

  readonly newFormat: boolean

  constructor(log: FitLog) {
    this.timeline = new ParamTimeline(log.params)
    this.newFormat = isNewParamFormat(this.timeline.lastValues)
  }

  get last(): Record<string, number> {
    return this.timeline.lastValues
  }

  name(name: string, compass: number): string {
    return compassParamName(name, compass, this.newFormat)
  }

  // Value in use at each sample if the param changed during the log, otherwise the (constant) last value
  series(name: string, time: number[], fallback: number): number | number[] {
    if (this.timeline.changedDuringLog(name)) {
      return (this.timeline.valuesAt(name, time) ?? []).map((value) => {
        if (Number.isFinite(value)) {
          return value
        }
        return fallback
      })
    }
    const value = this.last[name]
    return Number.isFinite(value) ? value : fallback
  }

  // [x, y, z] if constant, otherwise per sample
  vectorSeries(name: string, compass: number, time: number[], fallback: number): Vector | Field {
    const axes = AXES.map((axis) => this.series(`${this.name(name, compass)}_${axis}`, time, fallback))
    if (axes.every((value) => typeof value === 'number')) {
      return axes as Vector
    }
    function perSample(value: number | number[]): number[] {
      return typeof value === 'number' ? new Array(time.length).fill(value) : value
    }
    return { x: perSample(axes[0]), y: perSample(axes[1]), z: perSample(axes[2]) }
  }

  // Motor compensation the firmware applied at each sample, from the MOT and
  // MOTCT params in use at the time. Only current based compensation can be removed.
  motorSeries(compass: number, time: number[], current: number[] | null):
    { motorOffsets: Field | null, motorRemoved: boolean } {
    const motor = this.vectorSeries('MOT', compass, time, 0)
    const motorType = this.series('COMPASS_MOTCT', time, 0)
    // Per-motor compensation replaces the MOT one on the first compass, only dataflash MAG motor offsets have it
    const perMotor = compass === 1 ? this.series('COMPASS_PMOT_EN', time, 0) : 0
    if (Array.isArray(motor) && typeof motorType === 'number' && perMotor === 0
      && (motorType === 0 || motor.every((v) => v === 0))) {
      return { motorOffsets: null, motorRemoved: true }
    }
    let motorRemoved = true
    const motorOffsets: Field = {
      x: new Array(time.length), y: new Array(time.length), z: new Array(time.length),
    }
    for (let i = 0; i < time.length; i += 1) {
      const m = Array.isArray(motor) ? motor : [motor.x[i], motor.y[i], motor.z[i]]
      const type = typeof motorType === 'number' ? motorType : motorType[i]
      let amps = 0
      if ((typeof perMotor === 'number' ? perMotor : perMotor[i]) !== 0) {
        motorRemoved = false
      } else if (type !== 0 && m.some((v) => v !== 0)) {
        if (type === MOT_COMP_CURRENT && current) {
          amps = current[i]
        } else {
          motorRemoved = false
        }
      }
      motorOffsets.x[i] = amps * m[0]
      motorOffsets.y[i] = amps * m[1]
      motorOffsets.z[i] = amps * m[2]
    }
    return { motorOffsets, motorRemoved }
  }

  // COMPASS_ORIENTx and COMPASS_EXTERNx (EXTERNAL for the first compass), null if not in the log
  orientation(compass: number): OrientationParams | null {
    const orientationName = orientParamName(compass, this.newFormat)
    const externalName = externalParamName(compass, this.newFormat)
    const orientation = this.last[orientationName]
    const external = this.last[externalName]
    if (!Number.isFinite(orientation) || !Number.isFinite(external)) {
      return null
    }
    const board = Math.round(this.last.AHRS_ORIENTATION || 0)
    return {
      orientationName,
      externalName,
      orientation: Math.round(orientation),
      external: external !== 0,
      rotation: external !== 0 ? Math.round(orientation) : board,
      rotationParam: external !== 0 ? orientationName : 'AHRS_ORIENTATION',
    }
  }

  calibrationNames(compass: number): string[] {
    return ['OFS', 'DIA', 'ODI', 'MOT'].flatMap((name) => AXES.map((axis) => `${this.name(name, compass)}_${axis}`))
      .concat([this.name('SCALE', compass)])
  }
}

function prepareCompass(log: FitLog, compass: CompassSamples, params: LogParams): CompassInput {
  const { time, field: logged, instance } = compass
  const { battery, attitude } = log
  const current = battery ? interpolate(battery.time, battery.current, time) : null

  // Dataflash MAG messages log the offsets and motor compensation that were
  // applied, everything else uses the param values in use at each sample
  const isTlog = log.kind === 'tlog'
  const offsets = !isTlog && compass.offsets ? compass.offsets : params.vectorSeries('OFS', instance, time, 0)
  let motorOffsets: Field | null
  let motorRemoved = true
  if (!isTlog && compass.motor) {
    motorOffsets = compass.motor
  } else {
    ({ motorOffsets, motorRemoved } = params.motorSeries(instance, time, current))
  }

  const scale = params.series(params.name('SCALE', instance), time, 0)
  const raw = removeCalibration(logged, {
    offsets,
    motorOffsets,
    diagonals: params.vectorSeries('DIA', instance, time, 1),
    offDiagonals: params.vectorSeries('ODI', instance, time, 0),
    scale,
  })

  const nan = time.map(() => NaN)
  return {
    time,
    logged,
    raw,
    current,
    roll: attitude ? interpolate(attitude.time, attitude.roll, time, 2 * Math.PI) : nan,
    pitch: attitude ? interpolate(attitude.time, attitude.pitch, time) : nan,
    yaw: attitude ? interpolate(attitude.time, attitude.yaw, time, 2 * Math.PI) : nan,
    motorRemoved,
  }
}

function orientationCheck(
  input: CompassInput,
  params: LogParams,
  compass: number,
  earthField: Vector,
  options: FitOptions,
): OrientationCheck {
  const orientation = params.orientation(compass)
  if (!orientation) {
    return { checked: false, message: 'No COMPASS_ORIENT or COMPASS_EXTERN params in the log' }
  }
  if (params.timeline.changedDuringLog(orientation.rotationParam)) {
    return { checked: false, message: `${orientation.rotationParam} changed during the log` }
  }
  if (input.raw === null) {
    return { checked: false, message: 'No compass data' }
  }
  return checkOrientation({
    raw: input.raw,
    roll: input.roll,
    pitch: input.pitch,
    yaw: input.yaw,
    earthField,
    yawSource: options.yawSource,
    orientation: orientation.rotation,
    minCostRatio: orientation.external ? ORIENTATION_COST_RATIO : INTERNAL_ORIENTATION_COST_RATIO,
    // cost ratios don't need a fully converged fit for every rotation
    tolerance: 1e-6,
  })
}

interface FitMethod {
  options: FitOptions
  // bounded iron fit (boundedFit.ts) instead of fitCalibration
  bounded: boolean
}

interface Fitted {
  fit: FitOutcome
  before: number | null
  after: number | null
  fieldCheck: FieldCheck | null
}

// A part of the log fitted with a method, null if the log could not be split
interface PartFit {
  fit: FitOutcome | null
  holdout: Holdout
}

type PreparedInput = CompassInput & { raw: Field }

// A compass's samples, with the bins of the before and after errors once computed (they only depend on the
// raw field and attitude)
interface CompassData {
  input: PreparedInput
  common: { roll: number[], pitch: number[], yaw: number[], earthField: Vector, yawSource: YawSource }
  bins: number[] | null
}

function compassData(input: PreparedInput, earthField: Vector, yawSource: YawSource): CompassData {
  const { roll, pitch, yaw } = input
  return {
    input,
    common: {
      roll, pitch, yaw, earthField, yawSource,
    },
    bins: null,
  }
}

function sliceField(field: Field, start: number, end?: number): Field {
  return { x: field.x.slice(start, end), y: field.y.slice(start, end), z: field.z.slice(start, end) }
}

// Samples start to end of an input, the train or test part of the split (splitIndex()). It copies this compass's
// arrays, including the attitude and current already interpolated at its samples, but not the log's own attitude and
// battery series.
function sliceInput(input: PreparedInput, start: number, end?: number): PreparedInput {
  return {
    time: input.time.slice(start, end),
    logged: sliceField(input.logged, start, end),
    raw: sliceField(input.raw, start, end),
    current: input.current && input.current.slice(start, end),
    roll: input.roll.slice(start, end),
    pitch: input.pitch.slice(start, end),
    yaw: input.yaw.slice(start, end),
    motorRemoved: input.motorRemoved,
  }
}

function median(values: number[]): number {
  const sorted = Float64Array.from(values).sort()
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

// Median strength and inclination of a corrected field against the earth field, null without valid samples
export function fieldCheck(field: Field, roll: number[], pitch: number[], earthField: Vector): FieldCheck | null {
  const strengths: number[] = []
  const inclinations: number[] = []
  for (let i = 0; i < field.x.length; i += 1) {
    const [x, y, z] = [field.x[i], field.y[i], field.z[i]]
    const strength = Math.hypot(x, y, z)
    // earth frame down component, the last row of the body to earth rotation doesn't depend on the yaw
    const cosPitch = Math.cos(pitch[i])
    const down = -Math.sin(pitch[i]) * x + Math.sin(roll[i]) * cosPitch * y + Math.cos(roll[i]) * cosPitch * z
    if (strength > 0 && Number.isFinite(strength) && Number.isFinite(down)) {
      strengths.push(strength)
      inclinations.push(Math.asin(Math.min(1, Math.max(-1, down / strength))) * RAD_TO_DEG)
    }
  }
  const earthStrength = Math.hypot(...earthField)
  if (strengths.length === 0 || !(earthStrength > 0)) {
    return null
  }
  return {
    strengthRatio: median(strengths) / earthStrength,
    inclinationErrorDeg: median(inclinations) - Math.asin(earthField[2] / earthStrength) * RAD_TO_DEG,
  }
}

// Of the fitted field, not the logged one: the logged field measures the logged calibration's error (often hundreds
// of mGauss in the logs that need calibrating), not the location. A fit towards a wrong earth field can't match both
// its strength and inclination on rotating data, so a wrong location shows here.
function checkField(data: CompassData, fit: FitOutcome): FieldCheck | null {
  if (!fit.ok) {
    return null
  }
  const { input, common } = data
  return fieldCheck(applyCalibration(input.raw, fit.cal, input.current), common.roll, common.pitch, common.earthField)
}

function fitData(data: CompassData, { options, bounded }: FitMethod, starts: Calibration[] = []): FitOutcome {
  const fitInput = {
    raw: data.input.raw,
    ...data.common,
    current: options.fitMotor ? data.input.current : null,
    fitMotor: options.fitMotor,
    maxSamples: MAX_FIT_SAMPLES,
  }
  return bounded ? fitBoundedIron({ ...fitInput, starts }) : fitCalibration({ ...fitInput, fitType: options.fitType })
}

interface FitErrors {
  before: number
  after: number
  count: number
  // holdoutCoverage() of the samples where both are valid
  coverage: number
}

// Bin weighted RMS error of the logged field and with cal over the samples where both are valid
function fitErrors(data: CompassData, cal: Calibration): FitErrors | null {
  const { input, common } = data
  if (data.bins === null) {
    data.bins = fieldBins({ raw: input.raw, ...common, maxSamples: MAX_FIT_SAMPLES })
  }
  const pre = calibrationError({ corrected: input.logged, ...common })
  const post = calibrationError({ corrected: applyCalibration(input.raw, cal, input.current), ...common })
  const commonBins = data.bins.map((bin, i) => {
    if (Number.isFinite(post.errors[i]) && Number.isFinite(pre.errors[i])) {
      return bin
    }
    return -1
  })
  const count = commonBins.filter((bin) => bin >= 0).length
  if (count === 0) {
    return null
  }
  return {
    before: weightedRms(pre.errors, commonBins),
    after: weightedRms(post.errors, commonBins),
    count,
    coverage: holdoutCoverage(commonBins),
  }
}

function evaluate(data: CompassData, fit: FitOutcome): Fitted {
  const errors = fit.ok ? fitErrors(data, fit.cal) : null
  return {
    fit, before: errors?.before ?? null, after: errors?.after ?? null, fieldCheck: checkField(data, fit),
  }
}

interface CompassParts {
  train: CompassData
  test: CompassData
}

function holdoutError(error: HoldoutError, message: string | null = null): Holdout {
  return {
    before: null, after: null, error, message,
  }
}

// Fit on the first part of the log, checked on the rest
function fitPart(parts: CompassParts | null, method: FitMethod, starts: Calibration[] = []): PartFit {
  if (parts === null) {
    return { fit: null, holdout: holdoutError('no-split') }
  }
  const fit = fitData(parts.train, method, starts)
  if (!fit.ok) {
    return { fit, holdout: holdoutError('fit-failed', fit.message) }
  }
  const errors = fitErrors(parts.test, fit.cal)
  if (errors === null || errors.count < MIN_HOLDOUT_SAMPLES) {
    return { fit, holdout: holdoutError('few-samples') }
  }
  if (errors.coverage < MIN_HOLDOUT_COVERAGE) {
    return { fit, holdout: holdoutError('low-coverage') }
  }
  return {
    fit,
    holdout: {
      before: errors.before, after: errors.after, error: null, message: null,
    },
  }
}

// Split, stability and hold-out checks of a fit on the whole log against the fit on its first part
function partChecks(whole: Calibration, part: PartFit): GateCheck[] {
  if (part.fit === null) {
    return [{
      name: 'split', passed: false, error: 'no-split', message: null,
    }]
  }
  if (!part.fit.ok) {
    return [{
      name: 'split', passed: false, error: 'fit-failed', message: part.fit.message,
    }]
  }
  return [
    {
      name: 'split', passed: true, error: null, message: null,
    },
    stabilityCheck(whole, part.fit.cal),
    holdoutCheck(part.holdout),
  ]
}

function alternative(
  kind: AlternativeKind,
  options: FitOptions,
  fitted: Fitted,
  holdout: Holdout,
  optIn: boolean,
  warning: CompassAlternative['warning'],
): CompassAlternative {
  return {
    kind, options, ...fitted, holdout, optIn, warning,
  }
}

const PARTIAL_FIT_TYPES: FitType[] = ['offsets', 'scale']

// Each of types (simplest first), picked as the vendored 'auto' fit picks: the simplest valid fit, a more complex one
// only if it is valid and reduces the error by more than AUTO_FIT_IMPROVEMENT. Without a valid fit, the simplest one
// that succeeded. The picked fit has the candidates of all of them, as an 'auto' fit.
function fitPartial(whole: CompassData, parts: CompassParts | null, requested: FitOptions, types: FitType[]):
  { options: FitOptions, fitted: Fitted, holdout: Holdout } {
  const fits = types.map((fitType) => {
    const options: FitOptions = { ...requested, fitType }
    return { options, fit: fitData(whole, { options, bounded: false }) }
  })
  let chosen: typeof fits[number] | null = null
  let chosenError = Infinity
  for (const candidate of fits) {
    const { fit } = candidate
    if (fit.ok && fit.valid && fit.rmsError < (1 - AUTO_FIT_IMPROVEMENT) * chosenError) {
      chosen = candidate
      chosenError = fit.rmsError
    }
  }
  chosen = chosen ?? fits.find(({ fit }) => fit.ok) ?? fits[0]
  let { fit } = chosen
  if (fit.ok && fits.length > 1) {
    fit = {
      ...fit,
      candidates: fits.map(({ options, fit: other }) => ({
        fitType: options.fitType,
        ok: other.ok,
        valid: other.ok && other.valid,
        rmsError: other.ok ? other.rmsError : NaN,
        message: other.ok ? null : other.message,
      })),
    }
  }
  const { options } = chosen
  return { options, fitted: evaluate(whole, fit), holdout: fitPart(parts, { options, bounded: false }).holdout }
}

// Offsets or scale, as a partial fit
function fitFallback(whole: CompassData, parts: CompassParts | null, requested: FitOptions): CompassAlternative {
  const { options, fitted, holdout } = fitPartial(whole, parts, requested, PARTIAL_FIT_TYPES)
  return alternative('fallback', options, fitted, holdout, false, null)
}

// The unconstrained iron fit if it is in range, otherwise the bounded one, picked if it passes the gate on a
// log that is not level only, otherwise the fallback
function fitIron(whole: CompassData, parts: CompassParts | null, options: FitOptions, level: boolean): CompassPick {
  const iron: IronAssessment = {
    method: null, checks: [], passed: false, autoPicked: false, levelOnly: level, violatorChecks: null,
  }
  const unconstrained: FitMethod = { options, bounded: false }
  const fitted = evaluate(whole, fitData(whole, unconstrained))
  let candidate: Fitted | null = null
  let candidatePart: PartFit | null = null
  let violator: CompassAlternative | null = null
  if (!fitted.fit.ok) {
    iron.checks.push({ name: 'fit', passed: false, message: fitted.fit.message })
  } else if (fitted.fit.valid) {
    iron.method = 'unconstrained'
    iron.checks.push({
      name: 'range', passed: true, violations: [], bounded: false,
    })
    candidate = fitted
    candidatePart = fitPart(parts, unconstrained)
  } else {
    const unconstrainedPart = fitPart(parts, unconstrained)
    iron.violatorChecks = partChecks(fitted.fit.cal, unconstrainedPart)
    if (iron.violatorChecks.every((check) => check.passed)) {
      violator = alternative('unconstrained-iron', options, fitted, unconstrainedPart.holdout, true, 'out-of-range')
    }
    const bounded: FitMethod = { options, bounded: true }
    const boundedFit = evaluate(whole, fitData(whole, bounded, [fitted.fit.cal]))
    const { violations } = fitted.fit
    iron.checks.push({
      name: 'range', passed: boundedFit.fit.ok, violations, bounded: boundedFit.fit.ok,
    })
    if (boundedFit.fit.ok) {
      iron.method = 'bounded'
      const atBounds = 'atBounds' in boundedFit.fit ? boundedFit.fit.atBounds as string[] : []
      iron.checks.push(boundedCheck(fitted.after, boundedFit.after, atBounds))
      candidate = boundedFit
      const starts = unconstrainedPart.fit?.ok ? [unconstrainedPart.fit.cal] : []
      candidatePart = fitPart(parts, bounded, starts)
    } else {
      iron.checks.push(boundedCheck(fitted.after, null, [], boundedFit.fit.message))
    }
  }
  if (candidate?.fit.ok && candidatePart !== null) {
    iron.checks.push(...partChecks(candidate.fit.cal, candidatePart))
  }
  iron.passed = candidate !== null && iron.checks.every((check) => check.passed)
  iron.autoPicked = iron.passed && !level

  const alternatives: CompassAlternative[] = []
  if (iron.passed && candidate !== null && candidatePart !== null) {
    alternatives.push(alternative(
      'iron',
      options,
      candidate,
      candidatePart.holdout,
      !iron.autoPicked,
      level ? 'level-only' : null,
    ))
  }
  if (violator !== null) {
    alternatives.push(violator)
  }
  if (!iron.autoPicked) {
    alternatives.push(fitFallback(whole, parts, options))
  }
  const auto = alternatives.find((other) => !other.optIn) as CompassAlternative
  return {
    options: auto.options,
    fit: auto.fit,
    before: auto.before,
    after: auto.after,
    holdout: auto.holdout,
    fieldCheck: auto.fieldCheck,
    iron,
    alternatives,
  }
}

// An iron fit as fitIron() picks it, otherwise offsets or scale as the vendored 'auto' fit picks them
function fitPick(whole: CompassData, parts: CompassParts | null, options: FitOptions, level: boolean): CompassPick {
  if (options.fitType === 'iron') {
    return fitIron(whole, parts, options, level)
  }
  const types = options.fitType === 'scale' ? PARTIAL_FIT_TYPES : [options.fitType]
  const { options: chosen, fitted, holdout } = fitPartial(whole, parts, options, types)
  return {
    ...fitted, options: chosen, holdout, iron: null, alternatives: [],
  }
}

// The raw field as the firmware would give it with the rotation to instead of from, null for an unknown rotation.
// The bins depend on the raw field, they are computed again.
function reorientData(data: CompassData, from: number, to: number): CompassData | null {
  const raw = reorientField(data.input.raw, from, to)
  return raw && { input: { ...data.input, raw }, common: data.common, bins: null }
}

// The fit for the suggested orientation, with the same choice of fit and checks as for the logged one
function fitReoriented(
  whole: CompassData,
  parts: CompassParts | null,
  orientation: OrientationParams | null,
  check: OrientationCheck,
  options: FitOptions,
  level: boolean,
): ReorientedFit | null {
  if (!check.checked || check.suggestion === null || orientation === null) {
    return null
  }
  const rotation = check.suggestion
  const rotated = reorientData(whole, orientation.rotation, rotation)
  if (rotated === null) {
    const message = `Unknown rotation ${orientation.rotation}`
    return {
      rotation,
      options,
      fit: { ok: false, message },
      before: null,
      after: null,
      holdout: holdoutError('no-data'),
      fieldCheck: null,
      iron: null,
      alternatives: [],
    }
  }
  const train = parts && reorientData(parts.train, orientation.rotation, rotation)
  const test = parts && reorientData(parts.test, orientation.rotation, rotation)
  const rotatedParts = train && test ? { train, test } : null
  return { rotation, ...fitPick(rotated, rotatedParts, options, level) }
}

// split: the splitTime() of the log
function fitCompass(
  log: FitLog,
  compass: CompassSamples,
  split: number | null,
  params: LogParams,
  earthField: Vector,
  requested: FitOptions,
  level: boolean,
): CompassFit {
  const input = prepareCompass(log, compass, params)
  const options = { ...requested, fitMotor: requested.fitMotor && input.current !== null }
  const changedParams = params.calibrationNames(compass.instance).concat(['COMPASS_MOTCT'])
    .filter((name) => params.timeline.changedDuringLog(name))
  const result: CompassFit = {
    name: compass.name,
    instance: compass.instance,
    options,
    fit: { ok: false, message: 'No compass data' },
    before: null,
    after: null,
    holdout: holdoutError('no-data'),
    fieldCheck: null,
    iron: null,
    alternatives: [],
    logCalibration: calibrationFromParams(params.last, compass.instance),
    orientation: params.orientation(compass.instance),
    orientationCheck: { checked: false, message: 'No compass data' },
    motorRemoved: input.motorRemoved,
    changedParams,
    error: null,
    reoriented: null,
  }
  if (input.raw === null) {
    result.error = 'Existing iron calibration (DIA/ODI) is singular, cannot remove it'
    result.fit = { ok: false, message: result.error }
    return result
  }
  const { yawSource } = options
  const prepared = { ...input, raw: input.raw }
  const whole = compassData(prepared, earthField, yawSource)
  let parts: CompassParts | null = null
  if (split !== null) {
    const index = splitIndex(input.time, split)
    parts = {
      train: compassData(sliceInput(prepared, 0, index), earthField, yawSource),
      test: compassData(sliceInput(prepared, index), earthField, yawSource),
    }
  }
  Object.assign(result, fitPick(whole, parts, options, level))
  result.orientationCheck = orientationCheck(input, params, compass.instance, earthField, options)
  result.reoriented = fitReoriented(whole, parts, result.orientation, result.orientationCheck, options, level)
  return result
}

const LOG_PARAM_PATTERN = /^(COMPASS|AHRS_ORIENTATION$)/

// The reasons of assessCurrent() that mean the sensor reads wrong: a negative current, a high current with the motors
// off, a current that doesn't follow the motor output. Too few samples, a constant current, a vehicle never armed or
// a zero motor output only mean the log doesn't show the motor's effect. The vendored limits are not exported, so the
// reasons are matched.
const CURRENT_FAULTS = [/^negative /, / A with the motors off$/, /^does not follow the motor output /]

// Whether the battery current follows the motor output and arming, as MagFitTool's currentCheck, null without one
function checkCurrent(log: FitLog, params: LogParams): BatteryCurrentCheck | null {
  const { battery } = log
  if (battery === null) {
    return null
  }
  const throttle = throttleSeries(log.outputs, params.last)
  const check = assessCurrent({
    current: battery.current,
    throttle: throttle ? interpolate(throttle.time, throttle.throttle, battery.time) : null,
    armed: armedAt(log.arming, battery.time),
  })
  return {
    ...check,
    name: battery.name,
    fault: check.reasons.some((reason) => CURRENT_FAULTS.some((pattern) => pattern.test(reason))),
  }
}

// vehicle: of the log's summary, otherwise the autopilot's, to detect level only logs
export function computeFit(
  path: string,
  log: FitLog,
  location: SummaryLocation,
  options: FitOptions,
  vehicle: string | null = null,
): FitResult {
  const earthField = earthFieldNED(location.lat, location.lon)
  if (earthField === null) {
    throw new Error('Invalid location for the earth field')
  }
  const params = new LogParams(log)
  const split = splitTime(log)
  const level = levelOnly(log, vehicle)
  const currentCheck = checkCurrent(log, params)
  // the motor compensation applied in the log is still removed with the current
  const fitOptions = { ...options, fitMotor: options.fitMotor && currentCheck?.usable !== false }
  return {
    path,
    kind: log.kind,
    location,
    earthField,
    compasses: log.compasses.map((compass) => fitCompass(
      log,
      compass,
      split,
      params,
      earthField,
      fitOptions,
      level.level,
    )),
    logParams: Object.fromEntries(Object.entries(params.last).filter(([name]) => LOG_PARAM_PATTERN.test(name))),
    hasParams: log.params.length > 0,
    currentSource: log.battery?.name ?? null,
    currentCheck,
    levelOnly: level,
  }
}
