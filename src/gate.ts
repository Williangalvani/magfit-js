// When an iron calibration is trusted enough to be picked: it has to be in range (or a bounded fit
// close to the unconstrained one), barely change when fitted on the first part of the log only, and that fit
// has to beat the logged calibration on the rest of the log. Thresholds from a study on 110 logs, where
// unconstrained iron fits were often out of range or ill conditioned.
import type {
  AlternativeKind, Calibration, CompassPick, FitLog, FitResult, GateCheck, Holdout, LevelOnly,
} from './types'
import { NUM_BINS } from './vendor/tools/magfit'

export const GATE = {
  // the first part of the log is fitted, the rest checks it
  splitFraction: 0.7,
  // mGauss
  maxOffsetChange: 200,
  // DIA, ODI and SCALE
  maxIronChange: 0.1,
  // the hold-out error has to be this fraction lower than the logged calibration's
  minHoldoutGain: 0.1,
  // bounded fit error over the unconstrained one, above this the data want out of range params
  maxBoundedCostRatio: 1.25,
}

// Fewer test samples than this give no hold-out error, 4 s at the 20 ms decimation
export const MIN_HOLDOUT_SAMPLES = 200
// Nor test samples covering less than this fraction of the orientations (holdoutCoverage(), 1/80 per orientation
// bin): at least 4 bins, a vehicle sitting still at the end of the log fills one, rocking can fill two
export const MIN_HOLDOUT_COVERAGE = 0.05
// Samples an orientation bin needs to count for holdoutCoverage(), 0.2 s at the 20 ms decimation
export const MIN_HOLDOUT_BIN_SAMPLES = 10

// Degrees. All full iron logs below this were rovers, plus one Sub where iron could not be fitted on the first
// part, logs with good iron fits had 28 to 175 degrees.
export const LEVEL_TILT_SPREAD = 20
export const MIN_TILT_SAMPLES = 100

// Log summary vehicles (logSummary.js) and autopilot vehicle types (MAV_TYPE names) that stay level
export const LEVEL_VEHICLES = ['Rover', 'Boat', 'Ground Rover', 'Surface Boat']

// Split time at fraction of the compass samples' time span, null if the log has no time span. The samples before
// it are fitted, the rest check the fit.
export function splitTime(log: FitLog, fraction = GATE.splitFraction): number | null {
  let start = Infinity
  let end = -Infinity
  for (const { time } of log.compasses) {
    if (time.length > 0) {
      start = Math.min(start, time[0])
      end = Math.max(end, time[time.length - 1])
    }
  }
  return end > start ? start + fraction * (end - start) : null
}

// Fraction of the orientation bins (bin -1: none) with at least MIN_HOLDOUT_BIN_SAMPLES samples. The vendor
// binWeights() coverage, which the RMS weighting and the fit's own coverage use, counts a bin with one sample: a few
// stray samples while sitting still would pass MIN_HOLDOUT_COVERAGE.
export function holdoutCoverage(bins: ArrayLike<number>): number {
  const counts = new Array(NUM_BINS).fill(0)
  for (let i = 0; i < bins.length; i += 1) {
    if (bins[i] >= 0) {
      counts[bins[i]] += 1
    }
  }
  return counts.filter((count) => count >= MIN_HOLDOUT_BIN_SAMPLES).length / NUM_BINS
}

// First index of the (increasing) times at or after time, times.length if none
export function splitIndex(times: number[], time: number): number {
  let low = 0
  let high = times.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (times[middle] < time) {
      low = middle + 1
    } else {
      high = middle
    }
  }
  return low
}

// 99th percentile of the angle (degrees) between the body frame down direction and its mean, null with
// fewer than MIN_TILT_SAMPLES attitude samples
export function tiltSpread(attitude: FitLog['attitude']): number | null {
  const downs: number[][] = []
  attitude?.roll.forEach((roll, i) => {
    const pitch = attitude.pitch[i]
    if (Number.isFinite(roll) && Number.isFinite(pitch)) {
      downs.push([-Math.sin(pitch), Math.sin(roll) * Math.cos(pitch), Math.cos(roll) * Math.cos(pitch)])
    }
  })
  if (downs.length < MIN_TILT_SAMPLES) {
    return null
  }
  const sum = [0, 1, 2].map((k) => downs.reduce((total, down) => total + down[k], 0))
  const length = Math.hypot(sum[0], sum[1], sum[2])
  if (!(length > 0)) {
    return 180
  }
  const mean = sum.map((v) => v / length)
  const angles = downs.map((down) => {
    const dot = down[0] * mean[0] + down[1] * mean[1] + down[2] * mean[2]
    return Math.acos(Math.min(1, Math.max(-1, dot))) * 180 / Math.PI
  }).sort((a, b) => a - b)
  return angles[Math.ceil(0.99 * angles.length) - 1]
}

// Whether the log can't determine the vertical axis: a vehicle that stays level or too little tilt
export function levelOnly(log: FitLog, vehicle: string | null): LevelOnly {
  const spread = tiltSpread(log.attitude)
  let reason: LevelOnly['reason'] = null
  if (vehicle !== null && LEVEL_VEHICLES.includes(vehicle)) {
    reason = 'vehicle'
  } else if (spread !== null && spread < LEVEL_TILT_SPREAD) {
    reason = 'tilt'
  }
  return {
    level: reason !== null, reason, vehicle, tiltSpread: spread,
  }
}

function largest(x: number[], y: number[]): number {
  return Math.max(...x.map((v, i) => Math.abs(v - y[i])))
}

// Largest change of the offsets and of DIA, ODI and SCALE
export function calibrationChange(a: Calibration, b: Calibration): { offsetChange: number, ironChange: number } {
  return {
    offsetChange: largest(a.offsets, b.offsets),
    ironChange: Math.max(
      largest(a.diagonals, b.diagonals),
      largest(a.offDiagonals, b.offDiagonals),
      Math.abs(a.scale - b.scale),
    ),
  }
}

export function stabilityCheck(whole: Calibration, part: Calibration): GateCheck {
  const { offsetChange, ironChange } = calibrationChange(whole, part)
  return {
    name: 'stability',
    passed: offsetChange <= GATE.maxOffsetChange && ironChange <= GATE.maxIronChange,
    offsetChange,
    ironChange,
  }
}

export function holdoutGain(holdout: Holdout): number | null {
  const { before, after } = holdout
  return before !== null && after !== null && before > 0 ? 1 - after / before : null
}

export function holdoutCheck(holdout: Holdout): GateCheck {
  const { before, after, error } = holdout
  const gain = holdoutGain(holdout)
  return {
    name: 'holdout',
    passed: error === null && before !== null && after !== null && after < (1 - GATE.minHoldoutGain) * before,
    before,
    after,
    gain,
    error,
  }
}

// message: why the bounded fit failed, if it did
export function boundedCheck(
  unconstrainedAfter: number | null,
  boundedAfter: number | null,
  atBounds: string[],
  message: string | null = null,
): GateCheck {
  let ratio: number | null = null
  if (unconstrainedAfter !== null && boundedAfter !== null) {
    if (unconstrainedAfter > 0) {
      ratio = boundedAfter / unconstrainedAfter
    } else {
      ratio = boundedAfter > 0 ? Infinity : 1
    }
  }
  return {
    name: 'bounded',
    passed: message === null && ratio !== null && ratio <= GATE.maxBoundedCostRatio,
    unconstrainedAfter,
    boundedAfter,
    ratio,
    atBounds,
    message,
  }
}

function choosePick<T extends CompassPick>(pick: T, choice: AlternativeKind | undefined): T {
  const chosen = pick.alternatives.find((alternative) => alternative.kind === choice)
  if (chosen === undefined) {
    return pick
  }
  const {
    options, fit, before, after, holdout, fieldCheck,
  } = chosen
  return {
    ...pick, options, fit, before, after, holdout, fieldCheck,
  }
}

// The result with the chosen alternative of each compass (by instance) in place of its automatic pick, for
// planCalibration(). The fit for the suggested orientation gets the same choice, if it has that alternative.
export function applyFitChoices(result: FitResult, choices: Record<number, AlternativeKind | undefined>): FitResult {
  return {
    ...result,
    compasses: result.compasses.map((compass) => {
      const choice = choices[compass.instance]
      const chosen = choosePick(compass, choice)
      const reoriented = compass.reoriented && choosePick(compass.reoriented, choice)
      return reoriented === compass.reoriented ? chosen : { ...chosen, reoriented }
    }),
  }
}
