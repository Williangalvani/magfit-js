import { describe, expect, test } from 'bun:test'

import { LOW_COVERAGE } from '../fitNotes'
import type {
  Calibration, CompassFit, FitOutcome, FitResult, FitType, Holdout, ReorientedFit,
} from '../types'
import {
  applyOrientationChoices, compassVerdict, FIELD_CHECK, holdoutImprovement, locationMismatch, moreDataHint,
  orientationInUse, orientedCompass, VERDICT, verdictConfirmText, verdictHint,
} from '../verdict'

const CAL: Calibration = {
  offsets: [20, 30, -40], diagonals: [1, 1, 1], offDiagonals: [0, 0, 0], scale: 1, motor: [0, 0, 0],
}

function outcome(coverage = 0.5): FitOutcome {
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

function holdout(before: number | null, after: number | null, error: Holdout['error'] = null): Holdout {
  return {
    before, after, error, message: null,
  }
}

function compass(patch: Partial<CompassFit> = {}, fitType: FitType = 'offsets'): CompassFit {
  return {
    name: 'MAG[0]',
    instance: 1,
    options: { fitType, fitMotor: false, yawSource: 'mag' },
    fit: outcome(),
    before: 120,
    after: 20,
    holdout: holdout(100, 30),
    fieldCheck: { strengthRatio: 1.02, inclinationErrorDeg: -1 },
    iron: null,
    alternatives: [],
    logCalibration: CAL,
    orientation: null,
    orientationCheck: { checked: false, message: 'No attitude yaw data' },
    motorRemoved: true,
    changedParams: [],
    error: null,
    reoriented: null,
    ...patch,
  }
}

describe('compassVerdict', () => {
  test('ready when the hold-out error is clearly better and in range', () => {
    expect(compassVerdict(compass())).toEqual({ kind: 'ready', reason: 'ready', detail: null })
    expect(compassVerdict(compass({}, 'iron')).kind).toBe('ready')
    expect(verdictHint(compassVerdict(compass()), 'dive')).toBe(null)
  })

  test('failed when the hold-out error is worse than the logged calibration', () => {
    // 00000398, MMC5883: in sample better, much worse on the hold-out
    const worse = compassVerdict(compass({ before: 1900, after: 400, holdout: holdout(1913, 13252) }))
    expect(worse).toEqual({ kind: 'failed', reason: 'worse', detail: null })
    expect(verdictHint(worse, 'dive')).toBe(
      'Keeps its current calibration. To calibrate it, use a dive where you turned in full circles and tilted more.',
    )
    expect(compassVerdict(compass({ holdout: holdout(100, 100) })).reason).toBe('worse')
  })

  test('failed when out of range or the fit failed', () => {
    const fit = {
      ...outcome(),
      valid: false,
      violations: [{ name: 'OFS_X', value: 2000, range: [-1800, 1800] as [number, number] }],
    }
    const outOfRange = compassVerdict(compass({ fit }))
    expect(outOfRange).toEqual({ kind: 'failed', reason: 'out-of-range', detail: 'OFS_X' })
    expect(verdictHint(outOfRange, 'dive')).toContain('OFS_X')
    const failed = compassVerdict(compass({ fit: { ok: false, message: 'No compass data' } }))
    expect(failed).toEqual({ kind: 'failed', reason: 'fit-failed', detail: 'No compass data' })
    const worse = compassVerdict(compass({ holdout: holdout(100, 200) }))
    expect(verdictHint(failed, 'dive')).toBe(verdictHint(worse, 'dive'))
  })

  test('failure hints say the compass keeps its calibration', () => {
    const failures = [
      compass({ holdout: holdout(100, 200) }),
      compass({ motorRemoved: false }),
      compass({ fit: { ok: false, message: 'No compass data' } }),
    ]
    for (const failure of failures) {
      for (const noun of ['dive', 'run', 'log'] as const) {
        expect(verdictHint(compassVerdict(failure), noun)).toStartWith('Keeps its current calibration.')
      }
    }
  })

  test('failed when the logged motor compensation could not be removed', () => {
    expect(compassVerdict(compass({ motorRemoved: false }))).toEqual({ kind: 'failed', reason: 'motor', detail: null })
  })

  test('needs more data without a hold-out error', () => {
    for (const error of ['few-samples', 'low-coverage', 'no-split', 'fit-failed'] as Holdout['error'][]) {
      expect(compassVerdict(compass({ holdout: holdout(null, null, error) }))).toEqual({
        kind: 'needs-data', reason: 'no-holdout', detail: null,
      })
    }
    expect(compassVerdict(compass({ holdout: holdout(100, null) })).kind).toBe('needs-data')
  })

  test('needs more data with low coverage or a fit lacking attitude variation', () => {
    const low = compassVerdict(compass({ fit: outcome(LOW_COVERAGE - 0.01) }))
    expect(low).toEqual({ kind: 'needs-data', reason: 'low-coverage', detail: null })
    expect(verdictHint(low, 'dive')).toBe('Not applied by default, it keeps its current calibration. '
      + 'To calibrate it, turn in full circles and tilt more on your next dive.')
    const fewSamples = compassVerdict(compass({ holdout: holdout(null, null, 'few-samples') }))
    expect(verdictHint(fewSamples, 'dive')).toBe(verdictHint(low, 'dive'))
    const fit: FitOutcome = { ok: false, message: 'Not enough attitude coverage to fit iron: ...' }
    expect(compassVerdict(compass({ fit })).kind).toBe('needs-data')
  })

  test('an improvement below the margin is not ready', () => {
    const { minHoldoutGain, minHoldoutImprovement } = VERDICT
    // large relative gain, a few mGauss
    expect(compassVerdict(compass({ holdout: holdout(8, 8 - minHoldoutImprovement + 1) })).reason).toBe('small-gain')
    // many mGauss, small relative gain
    const small = 1000 * (1 - minHoldoutGain / 2)
    expect(compassVerdict(compass({ holdout: holdout(1000, small) }))).toEqual({
      kind: 'needs-data', reason: 'small-gain', detail: null,
    })
    expect(compassVerdict(compass({ holdout: holdout(1000, 1000 * (1 - minHoldoutGain)) })).kind).toBe('ready')
  })

  test('a fit that did not converge is not ready', () => {
    const fit = { ...outcome(), converged: false } as FitOutcome
    const notConverged = compassVerdict(compass({ fit }))
    expect(notConverged).toEqual({ kind: 'needs-data', reason: 'not-converged', detail: null })
    expect(verdictHint(notConverged, 'dive')).toContain('did not settle')
    // other problems come first
    expect(compassVerdict(compass({ fit, holdout: holdout(100, 200) })).reason).toBe('worse')
  })

  test('a field that doesn\'t match the location demotes Ready to needs more data', () => {
    const { maxStrengthError, maxInclinationError } = FIELD_CHECK
    function field(strengthRatio: number, inclinationErrorDeg: number): Partial<CompassFit> {
      return { fieldCheck: { strengthRatio, inclinationErrorDeg } }
    }
    const mismatches = [
      field(1 + maxStrengthError + 0.01, 0),
      field(1 - maxStrengthError - 0.01, 0),
      field(1, maxInclinationError + 1),
      field(1, -maxInclinationError - 1),
    ]
    for (const patch of mismatches) {
      const mismatch = compassVerdict(compass(patch))
      expect(mismatch).toEqual({ kind: 'needs-data', reason: 'location-mismatch', detail: null })
      expect(verdictHint(mismatch, 'dive')).toBe(
        'The magnetic field in this log doesn\'t match the location. Check the location, then calibrate again.',
      )
      expect(verdictConfirmText(mismatch)).toBe(
        'The magnetic field in this log doesn\'t match the location. Check the location, then apply anyway?',
      )
    }
    expect(locationMismatch(compass(field(1 + maxStrengthError - 0.01, maxInclinationError - 1)))).toBe(false)
    expect(compassVerdict(compass(field(1 - maxStrengthError + 0.01, -maxInclinationError + 1))).kind).toBe('ready')
    // not checked
    expect(compassVerdict(compass({ fieldCheck: null })).kind).toBe('ready')
    // only Ready is demoted
    expect(compassVerdict(compass({ ...field(2, 0), holdout: holdout(100, 200) })).reason).toBe('worse')
    expect(compassVerdict(compass({ ...field(2, 0), holdout: holdout(100, 98) })).reason).toBe('small-gain')
  })
})

describe('orientation choice', () => {
  const CHECK = {
    checked: true, correct: false, suggestion: 8, costRatio: 40, results: [], loggedRmsError: 100,
  } as unknown as CompassFit['orientationCheck']

  function reoriented(patch: Partial<ReorientedFit> = {}): ReorientedFit {
    return {
      rotation: 8,
      options: { fitType: 'scale', fitMotor: false, yawSource: 'mag' },
      fit: outcome(),
      before: 120,
      after: 4,
      holdout: holdout(100, 6),
      fieldCheck: null,
      iron: null,
      alternatives: [],
      ...patch,
    }
  }

  // the logged orientation's fit is worse on the hold-out than the logged calibration
  const misoriented = compass({ orientationCheck: CHECK, holdout: holdout(100, 200), reoriented: reoriented() })

  test('the fit of the chosen orientation', () => {
    const changed = orientedCompass(misoriented, 'change')
    expect(changed).toMatchObject({ after: 4, holdout: holdout(100, 6), options: { fitType: 'scale' } })
    expect(changed.orientationCheck).toBe(CHECK)
    expect(changed.reoriented).toBe(misoriented.reoriented)
    expect(orientedCompass(changed, 'change')).toEqual(changed)
    expect(orientedCompass(misoriented, 'keep')).toBe(misoriented)
    expect(compassVerdict(orientedCompass(misoriented, 'change')).kind).toBe('ready')
    expect(compassVerdict(orientedCompass(misoriented, 'keep')).reason).toBe('worse')
  })

  test('the pilot\'s choice, before one the better verdict, the suggested orientation on a tie', () => {
    expect(orientationInUse(misoriented, 'keep')).toBe('keep')
    expect(orientationInUse(misoriented, 'change')).toBe('change')
    expect(orientationInUse(misoriented, undefined)).toBe('change')
    const reorientedWorse = {
      ...misoriented, holdout: holdout(100, 30), reoriented: reoriented({ holdout: holdout(100, 300) }),
    }
    expect(orientationInUse(reorientedWorse, undefined)).toBe('keep')
    const bothReady = { ...misoriented, holdout: holdout(100, 30) }
    expect(orientationInUse(bothReady, undefined)).toBe('change')
    // a failed fit is below any verdict
    const reorientedFailed = { ...reorientedWorse, reoriented: reoriented({ fit: { ok: false, message: 'x' } }) }
    expect(orientationInUse({ ...reorientedFailed, holdout: holdout(100, 300) }, undefined)).toBe('keep')
  })

  test('the logged orientation without a suggestion', () => {
    const correct = compass({ reoriented: null })
    expect(orientationInUse(correct, 'change')).toBe('keep')
    expect(orientedCompass(correct, 'change')).toBe(correct)
  })

  test('the result as shown', () => {
    const result = {
      compasses: [misoriented, compass({ instance: 2 })],
    } as FitResult
    expect(applyOrientationChoices(result, {}).compasses.map(({ after }) => after)).toEqual([4, 20])
    expect(applyOrientationChoices(result, { 1: 'keep', 2: 'change' }).compasses.map(({ after }) => after))
      .toEqual([20, 20])
  })
})

describe('verdictConfirmText', () => {
  test('only compasses that need more data are confirmed', () => {
    expect(verdictConfirmText(compassVerdict(compass()))).toBe(null)
    expect(verdictConfirmText(compassVerdict(compass({ holdout: holdout(100, 200) })))).toBe(null)
    expect(verdictConfirmText(compassVerdict(compass({ fit: outcome(LOW_COVERAGE - 0.01) })))).toBe(
      'This compass needs more data. Its calibration may be worse than the current one. Apply it anyway?',
    )
  })
})

describe('motor hint', () => {
  test('covers any motor compensation, not only throttle based', () => {
    const hint = verdictHint(compassVerdict(compass({ motorRemoved: false })), 'dive')
    expect(hint).toBe('Keeps its current calibration. This dive used motor compensation that can\'t be undone.')
  })
})

describe('holdoutImprovement', () => {
  test('from the hold-out errors, not the in-sample ones', () => {
    expect(holdoutImprovement(holdout(100, 25))).toBe(0.75)
    expect(holdoutImprovement(holdout(1913, 13252))).toBeCloseTo(1 - 13252 / 1913, 10)
  })

  test('null when the hold-out could not be checked', () => {
    expect(holdoutImprovement(holdout(null, null, 'few-samples'))).toBe(null)
    expect(holdoutImprovement(holdout(0, 10))).toBe(null)
  })
})

describe('vehicle wording', () => {
  const VERDICTS = [
    compassVerdict(compass({ holdout: holdout(100, 200) })),
    compassVerdict(compass({ motorRemoved: false })),
    compassVerdict(compass({ fit: outcome(LOW_COVERAGE - 0.01) })),
    compassVerdict(compass({ fit: { ...outcome(), converged: false } as FitOutcome })),
  ]

  test('hints about the next recording use the vehicle\'s noun', () => {
    for (const verdict of VERDICTS) {
      expect(verdictHint(verdict, 'dive')).toContain('dive')
      expect(verdictHint(verdict, 'run')).toContain('run')
      expect(verdictHint(verdict, 'log')).toContain('log')
      expect(verdictHint(verdict, 'run')).not.toContain('dive')
      expect(verdictHint(verdict, 'log')).not.toContain('dive')
    }
    expect(moreDataHint('dive')).toBe('Turn in full circles and tilt more on your next dive.')
  })

  test('boats and rovers stay level, they are not asked to tilt', () => {
    for (const verdict of VERDICTS) {
      expect(verdictHint(verdict, 'run')).not.toContain('tilt')
    }
    expect(moreDataHint('run')).not.toContain('tilt')
  })
})
