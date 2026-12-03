import { describe, expect, test } from 'bun:test'

import { lowCoverage } from '../fitNotes'
import type {
  Calibration, CompassFit, FitOutcome, FitResult, FitType,
} from '../types'

const CAL: Calibration = {
  offsets: [20, 30, -40], diagonals: [1, 1, 1], offDiagonals: [0, 0, 0], scale: 1, motor: [0, 0, 0],
}

const FAILED: FitOutcome = { ok: false, message: 'Not enough samples' }

function outcome(coverage: number): FitOutcome {
  return {
    ok: true,
    fitType: 'offsets',
    valid: true,
    violations: [],
    warnings: [],
    cal: CAL,
    rmsError: 2,
    numSamples: 1500,
    coverage,
    excitation: 0.3,
    iterations: 5,
    converged: true,
  }
}

function compass(instance: number, fitType: FitType, fit: FitOutcome): CompassFit {
  return {
    name: `MAG[${instance - 1}]`,
    instance,
    options: { fitType, fitMotor: false, yawSource: 'mag' },
    fit,
    before: 30,
    after: 2,
    holdout: {
      before: 31, after: 3, error: null, message: null,
    },
    fieldCheck: null,
    iron: null,
    alternatives: [],
    logCalibration: CAL,
    orientation: null,
    orientationCheck: { checked: false, message: 'No attitude yaw data' },
    motorRemoved: true,
    changedParams: [],
    error: null,
    reoriented: null,
  }
}

function result(compasses: CompassFit[]): FitResult {
  return {
    path: '/ardupilot_logs/firmware/logs/00000042.BIN',
    kind: 'dataflash',
    location: { lat: -35, lon: 149, source: 'GPS' },
    earthField: [226.8, 48.2, -520.7],
    compasses,
    logParams: {},
    hasParams: true,
    currentSource: null,
    currentCheck: null,
    levelOnly: {
      level: false, reason: null, vehicle: null, tiltSpread: null,
    },
  }
}

describe('lowCoverage', () => {
  test('lowest coverage of the applied partial fits', () => {
    const fit = result([compass(1, 'offsets', outcome(0.1)), compass(2, 'scale', outcome(0.02))])
    expect(lowCoverage(fit, [1, 2])).toBe(0.02)
    expect(lowCoverage(fit, [1])).toBe(0.1)
    expect(lowCoverage(fit, [])).toBe(null)
  })

  test('not for enough coverage, full or failed fits', () => {
    expect(lowCoverage(result([compass(1, 'offsets', outcome(0.15))]), [1])).toBe(null)
    expect(lowCoverage(result([compass(1, 'iron', outcome(0.05))]), [1])).toBe(null)
    expect(lowCoverage(result([compass(1, 'offsets', FAILED)]), [1])).toBe(null)
  })
})
