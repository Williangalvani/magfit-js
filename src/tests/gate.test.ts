import { describe, expect, test } from 'bun:test'

import { computeFit } from '../fit'
import {
  applyFitChoices, GATE, holdoutCoverage, LEVEL_TILT_SPREAD, levelOnly, MIN_HOLDOUT_BIN_SAMPLES, MIN_HOLDOUT_COVERAGE,
  MIN_HOLDOUT_SAMPLES, splitIndex, splitTime, tiltSpread,
} from '../gate'
import type {
  Calibration, CompassFit, FitLog, FitOptions, GateCheck,
} from '../types'
import { earthFieldNED } from '../vendor/mavextra/earthfield'
import {
  applyCalibration, expectedFromYaw, NUM_BINS, rangeViolations, removeCalibration,
} from '../vendor/tools/magfit'
import { compassVerdict, FIELD_CHECK } from '../verdict'

const LOCATION = { lat: -35.3632621, lon: 149.1652374, source: 'GPS' }
const IRON: FitOptions = { fitType: 'iron', fitMotor: false, yawSource: 'mag' }

const TRUE_CAL: Calibration = {
  offsets: [120, -85, 240],
  diagonals: [1.04, 0.97, 0.99],
  offDiagonals: [0.03, -0.02, 0.015],
  scale: 1,
  motor: [2.5, -1.2, 4.0],
}

// The calibration the vehicle was using when the log was recorded
const OLD_CAL: Calibration = {
  offsets: [20, 30, -40], diagonals: [1, 1, 1], offDiagonals: [0, 0, 0], scale: 1, motor: [0, 0, 0],
}

function calParams(suffix: string, cal: Calibration): Record<string, number> {
  const params: Record<string, number> = {}
  const axes = ['X', 'Y', 'Z']
  axes.forEach((axis, i) => {
    params[`COMPASS_OFS${suffix}_${axis}`] = cal.offsets[i]
    params[`COMPASS_DIA${suffix}_${axis}`] = cal.diagonals[i]
    params[`COMPASS_ODI${suffix}_${axis}`] = cal.offDiagonals[i]
    params[`COMPASS_MOT${suffix}_${axis}`] = cal.motor[i]
  })
  params[`COMPASS_SCALE${suffix}`] = cal.scale
  return params
}

const OLD_PARAMS: Record<string, number> = {
  ...calParams('', OLD_CAL),
  ...calParams('2', OLD_CAL),
  COMPASS_MOTCT: 0,
  COMPASS_ORIENT: 0,
  COMPASS_EXTERNAL: 0,
  COMPASS_ORIENT2: 0,
  COMPASS_EXTERN2: 0,
  COMPASS_DEV_ID: 97539,
  COMPASS_DEV_ID2: 131874,
  COMPASS_DEV_ID3: 0,
  AHRS_ORIENTATION: 0,
}

function makeRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
}

function gaussian(random: () => number): number {
  return Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random())
}

interface LogOptions {
  n?: number
  maxTilt?: number
  // calibration that corrects the sensor, testCal after GATE.splitFraction of the log
  cal?: Calibration
  testCal?: Calibration
  compasses?: number
  seed?: number
  // the vehicle doesn't move after GATE.splitFraction of the log
  stillAfterSplit?: boolean
  // the calibration the log was recorded with
  loggedCal?: Calibration
}

// A 10 Hz log with random attitudes, logged with OLD_CAL
function syntheticLog({
  n = 3000, maxTilt = 60, cal = TRUE_CAL, testCal = cal, compasses = 1, seed = 1, stillAfterSplit = false,
  loggedCal = OLD_CAL,
}: LogOptions = {}): FitLog {
  const random = makeRandom(seed)
  const time: number[] = []
  const roll: number[] = []
  const pitch: number[] = []
  const yaw: number[] = []
  const current: number[] = []
  for (let i = 0; i < n; i += 1) {
    const still = stillAfterSplit && i >= GATE.splitFraction * n
    time.push(1000 + i * 100)
    roll.push(still ? 0 : (random() * 2 - 1) * maxTilt * Math.PI / 180)
    pitch.push(still ? 0 : (random() * 2 - 1) * maxTilt * Math.PI / 180)
    yaw.push(still ? 0.5 : (random() * 2 - 1) * Math.PI)
    current.push(5 + 25 * Math.abs(Math.sin(i / 50)))
  }
  const earthField = earthFieldNED(LOCATION.lat, LOCATION.lon) as [number, number, number]
  const expected = expectedFromYaw(earthField, roll, pitch, yaw)
  const logged = { x: [] as number[], y: [] as number[], z: [] as number[] }
  for (let i = 0; i < n; i += 1) {
    const sensorCal = i < GATE.splitFraction * n ? cal : testCal
    const measured = {
      x: [expected.x[i] + 2 * gaussian(random)],
      y: [expected.y[i] + 2 * gaussian(random)],
      z: [expected.z[i] + 2 * gaussian(random)],
    }
    const motorOffsets = sensorCal.motor.map((m) => m * current[i]) as [number, number, number]
    const raw = removeCalibration(measured, { ...sensorCal, motorOffsets })!
    const out = applyCalibration(raw, loggedCal)
    logged.x.push(out.x[0])
    logged.y.push(out.y[0])
    logged.z.push(out.z[0])
  }
  return {
    kind: 'dataflash',
    compasses: Array.from({ length: compasses }, (_, k) => ({
      name: `MAG[${k}]`, instance: k + 1, time, field: logged, offsets: null, motor: null,
    })),
    attitude: {
      time, roll, pitch, yaw,
    },
    battery: { name: 'BAT.Curr', time, current },
    outputs: null,
    arming: null,
    params: Object.entries({ ...OLD_PARAMS, ...calParams('', loggedCal), ...calParams('2', loggedCal) })
      .map(([name, value]) => [0, name, value]),
  }
}

function check(checks: GateCheck[], name: GateCheck['name']): GateCheck | undefined {
  return checks.find((other) => other.name === name)
}

function failed(compass: CompassFit): string[] {
  return (compass.iron?.checks ?? []).filter((other) => !other.passed).map((other) => other.name)
}

describe('split', () => {
  test('by compass time, at the first sample at or after the split time', () => {
    const log = syntheticLog({ n: 1000 })
    const time = splitTime(log)!
    const times = log.compasses[0].time
    expect(time).toBeCloseTo(times[0] + GATE.splitFraction * (times[999] - times[0]), 6)
    const index = splitIndex(times, time)
    expect(times[index - 1]).toBeLessThan(time)
    expect(times[index]).toBeGreaterThanOrEqual(time)
    expect(splitIndex(times, times[10])).toBe(10)
    expect(splitIndex(times, 0)).toBe(0)
    expect(splitIndex(times, Infinity)).toBe(1000)
    expect(splitIndex([], 5)).toBe(0)
  })

  test('not without a time span', () => {
    expect(splitTime({ ...syntheticLog({ n: 10 }), compasses: [] })).toBe(null)
  })
})

describe('iron gate', () => {
  test('a well excited log passes and iron is picked', () => {
    const result = computeFit('/logs/a.BIN', syntheticLog(), LOCATION, { ...IRON, fitMotor: true })
    const [compass] = result.compasses
    expect(result.levelOnly.level).toBe(false)
    expect(compass.iron?.method).toBe('unconstrained')
    expect(failed(compass)).toEqual([])
    expect(compass.iron?.checks.map((other) => other.name)).toEqual(['range', 'split', 'stability', 'holdout'])
    expect(compass.iron?.passed).toBe(true)
    expect(compass.iron?.autoPicked).toBe(true)
    expect(compass.options.fitType).toBe('iron')
    expect(compass.alternatives.map(({ kind, optIn }) => [kind, optIn])).toEqual([['iron', false]])
    expect(compass.fit.ok && compass.fit.valid).toBe(true)
    expect(compass.holdout.error).toBe(null)
    expect(compass.holdout.before).toBeGreaterThan(20)
    expect(compass.holdout.after).toBeLessThan(5)
    const stability = check(compass.iron!.checks, 'stability')
    expect(stability?.name === 'stability' && stability.offsetChange).toBeLessThan(10)
  })

  test('fails when the last part of the log differs', () => {
    // the vehicle was recalibrated: the logged calibration is right for the last 30%
    const log = syntheticLog({ cal: TRUE_CAL, testCal: OLD_CAL })
    const [compass] = computeFit('/logs/b.BIN', log, LOCATION, IRON).compasses
    expect(compass.iron?.passed).toBe(false)
    expect(compass.iron?.autoPicked).toBe(false)
    expect(failed(compass)).toContain('holdout')
    const holdout = check(compass.iron!.checks, 'holdout')
    expect(holdout?.name).toBe('holdout')
    if (holdout?.name === 'holdout') {
      expect(holdout.before).toBeLessThan(10)
      expect(holdout.after).toBeGreaterThan(100)
      expect(holdout.gain).toBeLessThan(0)
    }
    const stability = check(compass.iron!.checks, 'stability')
    expect(stability?.name === 'stability' && stability.offsetChange).toBeGreaterThan(0)
    // the fallback is picked, with scale: TRUE_CAL's iron makes it more than AUTO_FIT_IMPROVEMENT better than offsets
    expect(compass.options).toEqual({ ...IRON, fitType: 'scale' })
    expect(compass.alternatives.map(({ kind, optIn }) => [kind, optIn])).toEqual([['fallback', false]])
    expect(compass.holdout.error).toBe(null)
  })

  test('fails stability when the offsets change in the last part', () => {
    const shifted = { ...TRUE_CAL, offsets: [TRUE_CAL.offsets[0] + 900, TRUE_CAL.offsets[1], TRUE_CAL.offsets[2]] }
    const [compass] = computeFit('/logs/c.BIN', syntheticLog({ testCal: shifted as Calibration }), LOCATION, IRON)
      .compasses
    expect(failed(compass)).toContain('stability')
    const stability = check(compass.iron!.checks, 'stability')
    expect(stability?.name === 'stability' && stability.offsetChange).toBeGreaterThan(GATE.maxOffsetChange)
    expect(compass.iron?.autoPicked).toBe(false)
  })

  test('a failed iron fit falls back', () => {
    const [compass] = computeFit('/logs/d.BIN', syntheticLog({ maxTilt: 3 }), LOCATION, IRON).compasses
    expect(compass.iron?.method).toBe(null)
    expect(compass.iron?.checks.map((other) => other.name)).toEqual(['fit'])
    expect(compass.options.fitType).toBe('offsets')
    expect(compass.fit.ok).toBe(true)
  })

  test('an out of range fit that is stable is an opt-in alternative that is never picked or applied', () => {
    const outOfRange: Calibration = { ...TRUE_CAL, diagonals: [1.02, 0.98, 0.5], motor: [0, 0, 0] }
    const result = computeFit('/logs/e.BIN', syntheticLog({ cal: outOfRange }), LOCATION, IRON)
    const [compass] = result.compasses
    expect(compass.iron?.method).toBe('bounded')
    const range = check(compass.iron!.checks, 'range')
    expect(range?.name === 'range' && range.bounded).toBe(true)
    expect(range?.name === 'range' && range.violations.map(({ name }) => name)).toContain('DIA_Z')
    const bounded = check(compass.iron!.checks, 'bounded')
    expect(bounded?.passed).toBe(false)
    expect(bounded?.name === 'bounded' && bounded.ratio).toBeGreaterThan(GATE.maxBoundedCostRatio)
    expect(bounded?.name === 'bounded' && bounded.atBounds).toContain('DIA_Z')
    expect(compass.iron?.violatorChecks?.every((other) => other.passed)).toBe(true)
    expect(compass.iron?.autoPicked).toBe(false)

    expect(compass.alternatives.map(({ kind, optIn, warning }) => [kind, optIn, warning])).toEqual([
      ['unconstrained-iron', true, 'out-of-range'],
      ['fallback', false, null],
    ])
    expect(compass.options.fitType).toBe('scale')
    expect(compass.fit.ok && compass.fit.violations).toEqual([])

    // planCalibration blocks it through the violations (apply.test.ts)
    const [chosen] = applyFitChoices(result, { 1: 'unconstrained-iron' }).compasses
    expect(chosen.fit.ok && chosen.fit.valid).toBe(false)
    expect(chosen.fit.ok && chosen.fit.violations.map(({ name }) => name)).toContain('DIA_Z')
  })

  test('the bounded fit is used when it is close to the unconstrained one', () => {
    // just out of range: the bounded fit at ODI_X 0.2 costs little more
    const justOut: Calibration = { ...TRUE_CAL, offDiagonals: [0.203, -0.02, 0.015], motor: [0, 0, 0] }
    const [compass] = computeFit('/logs/f.BIN', syntheticLog({ cal: justOut }), LOCATION, IRON).compasses
    expect(compass.iron?.method).toBe('bounded')
    const bounded = check(compass.iron!.checks, 'bounded')
    expect(bounded?.name === 'bounded' && bounded.atBounds).toEqual(['ODI_X'])
    expect(failed(compass)).toEqual([])
    expect(compass.iron?.autoPicked).toBe(true)
    expect(compass.fit.ok && rangeViolations(compass.fit.cal)).toEqual([])
    expect(compass.alternatives[0].kind).toBe('iron')
  })
})

describe('level only logs', () => {
  test('by vehicle', () => {
    const log = syntheticLog({ n: 500 })
    expect(levelOnly(log, 'Rover')).toMatchObject({ level: true, reason: 'vehicle', vehicle: 'Rover' })
    expect(levelOnly(log, 'Surface Boat').reason).toBe('vehicle')
    expect(levelOnly(log, 'Copter')).toMatchObject({ level: false, reason: null })
    expect(levelOnly(log, null).level).toBe(false)
  })

  test('by tilt spread', () => {
    const level = syntheticLog({ n: 500, maxTilt: 5 })
    const tilted = syntheticLog({ n: 500, maxTilt: 60 })
    expect(tiltSpread(level.attitude)).toBeLessThan(LEVEL_TILT_SPREAD)
    expect(tiltSpread(tilted.attitude)).toBeGreaterThan(LEVEL_TILT_SPREAD)
    expect(levelOnly(level, 'Copter')).toMatchObject({ level: true, reason: 'tilt' })
    expect(levelOnly(tilted, 'Copter')).toMatchObject({ level: false, reason: null })
  })

  test('unknown with too few attitude samples', () => {
    const short = syntheticLog({ n: 50, maxTilt: 5 })
    expect(tiltSpread(short.attitude)).toBe(null)
    expect(levelOnly(short, null)).toEqual({
      level: false, reason: null, vehicle: null, tiltSpread: null,
    })
  })

  test('iron that passes the gate is opt-in', () => {
    const result = computeFit('/logs/g.BIN', syntheticLog({ compasses: 2 }), LOCATION, IRON, 'Rover')
    expect(result.levelOnly.reason).toBe('vehicle')
    const [compass, other] = result.compasses
    expect(compass.iron?.passed).toBe(true)
    expect(compass.iron?.autoPicked).toBe(false)
    expect(compass.iron?.levelOnly).toBe(true)
    expect(compass.alternatives.map(({ kind, optIn, warning }) => [kind, optIn, warning])).toEqual([
      ['iron', true, 'level-only'],
      ['fallback', false, null],
    ])
    expect(compass.options.fitType).toBe('offsets')

    const chosen = applyFitChoices(result, { 1: 'iron' })
    const iron = compass.alternatives[0]
    expect(chosen.compasses[0]).toMatchObject({
      options: iron.options, fit: iron.fit, before: iron.before, after: iron.after, holdout: iron.holdout,
    })
    expect(chosen.compasses[0].orientationCheck).toBe(compass.orientationCheck)
    expect(chosen.compasses[1]).toBe(other)
    expect(applyFitChoices(result, { 1: 'fallback' }).compasses[0].fit).toBe(compass.fit)
    expect(applyFitChoices(result, {}).compasses).toEqual(result.compasses)
  })

  test('the fit for the suggested orientation gets the same choice', () => {
    const result = computeFit('/logs/g.BIN', syntheticLog({ compasses: 1 }), LOCATION, IRON, 'Rover')
    const [compass] = result.compasses
    const reoriented = { ...compass, rotation: 8, alternatives: compass.alternatives.slice(0, 1) }
    const misoriented = { ...result, compasses: [{ ...compass, reoriented }] }
    const iron = compass.alternatives[0]
    expect(applyFitChoices(misoriented, { 1: 'iron' }).compasses[0].reoriented).toMatchObject({
      rotation: 8, options: iron.options, fit: iron.fit, after: iron.after,
    })
    // it doesn't have that alternative
    const fallback = applyFitChoices(misoriented, { 1: 'fallback' }).compasses[0]
    expect(fallback.reoriented).toBe(reoriented)
    expect(applyFitChoices(misoriented, {}).compasses[0]).toBe(misoriented.compasses[0])
  })
})

describe('hold-out error', () => {
  test('for partial fits', () => {
    const [compass] = computeFit('/logs/h.BIN', syntheticLog({ maxTilt: 3 }), LOCATION, {
      ...IRON, fitType: 'offsets',
    }).compasses
    expect(compass.iron).toBe(null)
    expect(compass.alternatives).toEqual([])
    expect(compass.holdout.error).toBe(null)
    expect(compass.holdout.after).toBeLessThan(compass.holdout.before!)
  })

  test('not with too few test samples', () => {
    // 30% of 600 samples is fewer than MIN_HOLDOUT_SAMPLES
    expect(0.3 * 600).toBeLessThan(MIN_HOLDOUT_SAMPLES)
    const [compass] = computeFit('/logs/i.BIN', syntheticLog({ n: 600 }), LOCATION, {
      ...IRON, fitType: 'offsets',
    }).compasses
    expect(compass.fit.ok).toBe(true)
    expect(compass.holdout).toEqual({
      before: null, after: null, error: 'few-samples', message: null,
    })
    expect(compassVerdict(compass).kind).toBe('needs-data')
  })

  test('not when the test samples cover too few orientations', () => {
    const result = computeFit('/logs/j.BIN', syntheticLog({ stillAfterSplit: true }), LOCATION, IRON)
    const [compass] = result.compasses
    expect(compass.fit.ok).toBe(true)
    expect(compass.holdout).toEqual({
      before: null, after: null, error: 'low-coverage', message: null,
    })
    expect(compassVerdict(compass)).toMatchObject({ kind: 'needs-data', reason: 'no-holdout' })
    // and the gate fails like with too few samples
    expect(compass.iron?.autoPicked).toBe(false)
    expect(failed(compass)).toContain('holdout')
  })

  test('the coverage minimum is four orientation bins, a vehicle sitting still fills one', () => {
    expect(MIN_HOLDOUT_COVERAGE).toBe(4 / NUM_BINS)
  })

  test('the coverage only counts bins with enough samples', () => {
    function bins(samples: number): number[] {
      return [0, 1, 2, 3].flatMap((bin) => new Array(samples).fill(bin))
    }
    expect(holdoutCoverage(bins(1))).toBeLessThan(MIN_HOLDOUT_COVERAGE)
    expect(holdoutCoverage(bins(MIN_HOLDOUT_BIN_SAMPLES - 1))).toBeLessThan(MIN_HOLDOUT_COVERAGE)
    expect(holdoutCoverage(bins(MIN_HOLDOUT_BIN_SAMPLES))).toBeGreaterThanOrEqual(MIN_HOLDOUT_COVERAGE)
    // sitting still with a few stray samples in other bins
    const still = [...new Array(300).fill(5), 0, 1, 2, -1]
    expect(holdoutCoverage(still)).toBe(1 / NUM_BINS)
    expect(holdoutCoverage([])).toBe(0)
  })
})

describe('offsets or scale', () => {
  // what partialFitOptions() requests when the log allows scale
  const PARTIAL: FitOptions = { ...IRON, fitType: 'scale' }

  function scaled(scale: number): Calibration {
    return {
      offsets: [120, -85, 240], diagonals: [1, 1, 1], offDiagonals: [0, 0, 0], scale, motor: [0, 0, 0],
    }
  }

  function candidates(compass: CompassFit): [string, boolean][] {
    return compass.fit.ok ? (compass.fit.candidates ?? []).map(({ fitType, valid }) => [fitType, valid]) : []
  }

  test('scale is picked when the compass has a scale error', () => {
    // level, iron is not possible and falls back
    const log = syntheticLog({ cal: scaled(1.15), maxTilt: 3 })
    for (const options of [PARTIAL, IRON]) {
      const [compass] = computeFit('/logs/s.BIN', log, LOCATION, options).compasses
      expect(compass.options).toEqual({ ...IRON, fitType: 'scale' })
      expect(compass.fit.ok && compass.fit.fitType).toBe('scale')
      expect(compass.fit.ok && compass.fit.cal.scale).toBeCloseTo(1.15, 2)
      expect(candidates(compass)).toEqual([['offsets', true], ['scale', true]])
      expect(compass.holdout.error).toBe(null)
      expect(compass.fieldCheck).not.toBe(null)
    }
  })

  test('offsets are picked when scale does not reduce the error enough', () => {
    const log = syntheticLog({ cal: scaled(1), maxTilt: 3 })
    for (const options of [PARTIAL, IRON]) {
      const [compass] = computeFit('/logs/t.BIN', log, LOCATION, options).compasses
      expect(compass.options).toEqual({ ...IRON, fitType: 'offsets' })
      expect(compass.fit.ok && compass.fit.cal.scale).toBe(1)
      expect(candidates(compass)).toEqual([['offsets', true], ['scale', true]])
      expect(compass.holdout.error).toBe(null)
    }
  })

  test('only offsets when only offsets are requested', () => {
    const [compass] = computeFit('/logs/u.BIN', syntheticLog({ cal: scaled(1.15), maxTilt: 3 }), LOCATION, {
      ...IRON, fitType: 'offsets',
    }).compasses
    expect(compass.options.fitType).toBe('offsets')
    expect(candidates(compass)).toEqual([])
  })
})

describe('field check', () => {
  const OFFSETS: FitOptions = { ...IRON, fitType: 'offsets' }

  const cal: Calibration = { ...TRUE_CAL, motor: [0, 0, 0] }
  const defaults: Calibration = {
    offsets: [0, 0, 0], diagonals: [1, 1, 1], offDiagonals: [0, 0, 0], scale: 1, motor: [0, 0, 0],
  }
  // recorded in Canberra, fitted for Reykjavik
  const wrong = { lat: 64.1, lon: -21.9, source: 'fallback' }

  test('the fitted field matches the earth field at the right location, however far off the logged one is', () => {
    for (const loggedCal of [OLD_CAL, defaults]) {
      const [compass] = computeFit('/logs/k.BIN', syntheticLog({ cal, loggedCal }), LOCATION, IRON).compasses
      expect(Math.abs(compass.fieldCheck!.strengthRatio - 1)).toBeLessThan(0.02)
      expect(Math.abs(compass.fieldCheck!.inclinationErrorDeg)).toBeLessThan(2)
      expect(compassVerdict(compass).kind).toBe('ready')
    }
  })

  test('each alternative has the field check of its own fit', () => {
    // level only: the iron fit is opt-in next to the fallback
    const [compass] = computeFit('/logs/m.BIN', syntheticLog({ cal }), LOCATION, IRON, 'Rover').compasses
    expect(compass.alternatives.length).toBeGreaterThan(1)
    expect(compass.alternatives.every((alternative) => alternative.fieldCheck !== null)).toBe(true)
    expect(new Set(compass.alternatives.map((alternative) => alternative.fieldCheck!.strengthRatio)).size)
      .toBe(compass.alternatives.length)
  })

  test('a wrong location is not ready, even though the fit improves the errors', () => {
    for (const loggedCal of [OLD_CAL, defaults]) {
      const [compass] = computeFit('/logs/l.BIN', syntheticLog({ cal, loggedCal }), wrong, OFFSETS).compasses
      expect(compass.fit.ok).toBe(true)
      expect(compass.holdout.after).toBeLessThan(compass.holdout.before!)
      expect(Math.abs(compass.fieldCheck!.inclinationErrorDeg)).toBeGreaterThan(FIELD_CHECK.maxInclinationError)
      expect(compassVerdict(compass)).toMatchObject({ kind: 'needs-data', reason: 'location-mismatch' })
    }
  })

  test('none when the fit failed', () => {
    const log = syntheticLog({ n: 3 })
    const [compass] = computeFit('/logs/n.BIN', log, LOCATION, OFFSETS).compasses
    expect(compass.fit.ok).toBe(false)
    expect(compass.fieldCheck).toBe(null)
  })
})

describe('battery current check', () => {
  const MOTOR: FitOptions = { ...IRON, fitMotor: true }
  const log = syntheticLog({ n: 1000, compasses: 2 })
  const { time } = log.battery!

  test('a constant negative current is not used for motor compensation', () => {
    const negative = { ...log, battery: { name: 'BAT.Curr', time, current: time.map(() => -133) } }
    const result = computeFit('/logs/v.BIN', negative, LOCATION, MOTOR)
    expect(result.currentCheck).toMatchObject({
      name: 'BAT.Curr', usable: false, median: -133, correlation: null, fault: true,
    })
    expect(result.currentCheck?.reasons).toEqual(['negative (median -133.0 A)', 'constant (-133.0 to -133.0 A)'])
    for (const compass of result.compasses) {
      expect(compass.options.fitMotor).toBe(false)
      expect(compass.alternatives.every((alternative) => !alternative.options.fitMotor)).toBe(true)
      expect(compass.fit.ok && compass.fit.cal.motor).toEqual([0, 0, 0])
    }
  })

  test('a current that varies is used', () => {
    const result = computeFit('/logs/w.BIN', log, LOCATION, MOTOR)
    expect(result.currentCheck).toMatchObject({
      name: 'BAT.Curr', usable: true, reasons: [], fault: false,
    })
    expect(result.compasses.every((compass) => compass.options.fitMotor)).toBe(true)
  })

  test('a good sensor on a log rotated by hand is not a fault, the log only has no motor data', () => {
    const idle: FitLog = {
      ...log,
      battery: { name: 'BAT.Curr', time, current: time.map(() => 0.3) },
      arming: { time: [time[0]], armed: [false] },
    }
    const result = computeFit('/logs/z.BIN', idle, LOCATION, MOTOR)
    expect(result.currentCheck).toMatchObject({ usable: false, fault: false })
    expect(result.currentCheck?.reasons).toEqual([
      'constant (0.3 to 0.3 A)', 'the vehicle was not armed during the log',
    ])
    expect(result.compasses.every((compass) => !compass.options.fitMotor)).toBe(true)
  })

  test('a current that does not follow the motor output is a fault', () => {
    const params = [...log.params, [0, 'SERVO1_FUNCTION', 33] as [number, string, number]]
    const span = time[time.length - 1] - time[0]
    const ramp = time.map((value) => (value - time[0]) / span)
    const backwards: FitLog = {
      ...log,
      params,
      battery: { name: 'BAT.Curr', time, current: ramp.map((value) => 30 - 20 * value) },
      outputs: { name: 'RCOU', time, channels: { 1: ramp.map((value) => 1100 + 800 * value) } },
    }
    const result = computeFit('/logs/c.BIN', backwards, LOCATION, MOTOR)
    expect(result.currentCheck?.reasons).toContainEqual(expect.stringMatching(/^does not follow the motor output/))
    expect(result.currentCheck?.fault).toBe(true)
  })

  test('with the motor output and arming of the log', () => {
    const params = [...log.params, [0, 'SERVO1_FUNCTION', 33] as [number, string, number]]
    const idle: FitLog = {
      ...log,
      params,
      outputs: { name: 'RCOU', time, channels: { 1: time.map(() => 1100) } },
      arming: { time: [time[0]], armed: [false] },
    }
    const result = computeFit('/logs/x.BIN', idle, LOCATION, MOTOR)
    expect(result.currentCheck?.usable).toBe(false)
    expect(result.currentCheck?.reasons).toContain('the vehicle was not armed during the log')
    expect(result.currentCheck?.reasons).toContainEqual(expect.stringMatching(/A with the motors off$/))
    expect(result.currentCheck?.fault).toBe(true)
    expect(result.compasses[0].options.fitMotor).toBe(false)
  })

  test('none without a current', () => {
    const result = computeFit('/logs/y.BIN', { ...log, battery: null }, LOCATION, MOTOR)
    expect(result.currentCheck).toBe(null)
    expect(result.compasses[0].options.fitMotor).toBe(false)
  })
})

describe('logged motor compensation', () => {
  const OFFSETS: FitOptions = { ...IRON, fitType: 'offsets' }
  const log = syntheticLog({ n: 400, compasses: 2 })

  function withParams(params: Record<string, number>, kind: FitLog['kind']): FitLog {
    const extra = Object.entries(params).map(([name, value]) => [0, name, value] as [number, string, number])
    return { ...log, kind, params: [...log.params, ...extra] }
  }

  test('per-motor compensation of the first compass can\'t be removed without logged motor offsets', () => {
    for (const kind of ['tlog', 'dataflash'] as const) {
      const [first, second] = computeFit('/logs/p', withParams({ COMPASS_PMOT_EN: 1 }, kind), LOCATION, OFFSETS)
        .compasses
      expect(first.motorRemoved).toBe(false)
      expect(second.motorRemoved).toBe(true)
    }
    const off = computeFit('/logs/p', withParams({ COMPASS_PMOT_EN: 0 }, 'tlog'), LOCATION, OFFSETS)
    expect(off.compasses.map(({ motorRemoved }) => motorRemoved)).toEqual([true, true])
  })

  test('dataflash MAG motor offsets include it', () => {
    const zeros = log.compasses[0].time.map(() => 0)
    const pmot = withParams({ COMPASS_PMOT_EN: 1 }, 'dataflash')
    const motor = { x: zeros, y: zeros, z: zeros }
    const logged = { ...pmot, compasses: pmot.compasses.map((compass) => ({ ...compass, motor })) }
    expect(computeFit('/logs/p', logged, LOCATION, OFFSETS).compasses[0].motorRemoved).toBe(true)
  })
})
