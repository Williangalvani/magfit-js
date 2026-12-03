// Whether a compass's selected fit is worth applying, for the pilot. Separate from the iron gate (gate.ts):
// it judges whichever fit is selected, on its hold-out error against the logged calibration.
import { t } from 'ttag'

import { LOW_COVERAGE } from './fitNotes'
import { holdoutGain } from './gate'
import type {
  CompassFit, FitResult, Holdout, OrientationChoice,
} from './types'
import type { RunNoun } from './wording'

export const VERDICT = {
  // the hold-out error has to be at least this fraction lower than the logged calibration's
  minHoldoutGain: 0.05,
  // and at least this much lower (mGauss), so noise isn't Ready
  minHoldoutImprovement: 5,
}

// The errors only measure the field against the earth field at the location, so with a wrong location the fit bends
// towards the wrong field and still improves them. The median fitted field (CompassFit.fieldCheck) has to match it
// this well: a fit towards a wrong earth field can't match both its strength and inclination on rotating data. The
// logged field isn't checked, it measures the logged calibration's error (often far off), not the location.
export const FIELD_CHECK = {
  // fraction off the earth field strength
  maxStrengthError: 0.15,
  // degrees
  maxInclinationError: 10,
}

export type VerdictKind = 'ready' | 'needs-data' | 'failed'

export type VerdictReason = 'ready'
  // needs-data
  | 'no-holdout' | 'low-coverage' | 'small-gain' | 'not-converged' | 'location-mismatch'
  // failed
  | 'fit-failed' | 'out-of-range' | 'motor' | 'worse'

export interface CompassVerdict {
  kind: VerdictKind
  reason: VerdictReason
  // The fit failure message for fit-failed, the out of range param names for out-of-range
  detail: string | null
}

// Fit failures (fitBlocker() of the vendored magfit) that more varied attitudes would fix
const DATA_FAILURE = /^(Not enough|No attitude)/

function verdict(kind: VerdictKind, reason: VerdictReason, detail: string | null = null): CompassVerdict {
  return { kind, reason, detail }
}

// Fraction the hold-out error is lower than the logged calibration's, null if it could not be checked
export function holdoutImprovement(holdout: Holdout): number | null {
  return holdout.error === null ? holdoutGain(holdout) : null
}

export function orientationSuggestion(compass: CompassFit): number | null {
  return compass.orientationCheck.checked ? compass.orientationCheck.suggestion : null
}

// The compass with the fit for an orientation: for 'change', the one fitted for the suggested orientation
export function orientedCompass(compass: CompassFit, choice: OrientationChoice): CompassFit {
  const { reoriented } = compass
  if (choice === 'keep' || reoriented === null) {
    return compass
  }
  const { rotation: _, ...pick } = reoriented
  return { ...compass, ...pick }
}

const KIND_RANK: Record<VerdictKind, number> = { failed: 1, 'needs-data': 2, ready: 3 }

function verdictRank(compass: CompassFit): number {
  return compass.fit.ok ? KIND_RANK[compassVerdict(compass).kind] : 0
}

// The orientation a compass is shown and planned with: the pilot's choice, before one the orientation whose fit has
// the better verdict, the suggested one on a tie (the orientation check found it fits much better). The logged one
// without a suggestion.
export function orientationInUse(compass: CompassFit, choice: OrientationChoice | undefined): OrientationChoice {
  if (orientationSuggestion(compass) === null || compass.reoriented === null) {
    return 'keep'
  }
  if (choice !== undefined) {
    return choice
  }
  return verdictRank(compass) > verdictRank(orientedCompass(compass, 'change')) ? 'keep' : 'change'
}

// The result with the fit of each compass for its orientation in use, what the dialog shows. planCalibration() takes
// the result without it and the choices.
export function applyOrientationChoices(
  result: FitResult,
  choices: Record<number, OrientationChoice | undefined>,
): FitResult {
  return {
    ...result,
    compasses: result.compasses.map((compass) => orientedCompass(
      compass,
      orientationInUse(compass, choices[compass.instance]),
    )),
  }
}

// Whether the field doesn't match the earth field at the location, false if it could not be checked
export function locationMismatch({ fieldCheck }: CompassFit): boolean {
  if (!fieldCheck) {
    return false
  }
  return Math.abs(fieldCheck.strengthRatio - 1) > FIELD_CHECK.maxStrengthError
    || Math.abs(fieldCheck.inclinationErrorDeg) > FIELD_CHECK.maxInclinationError
}

export function compassVerdict(compass: CompassFit): CompassVerdict {
  const { fit, holdout } = compass
  if (!fit.ok) {
    return DATA_FAILURE.test(fit.message)
      ? verdict('needs-data', 'low-coverage')
      : verdict('failed', 'fit-failed', fit.message)
  }
  if (!fit.valid || fit.violations.length > 0) {
    return verdict('failed', 'out-of-range', fit.violations.map((violation) => violation.name).join(', '))
  }
  if (compass.motorRemoved === false) {
    return verdict('failed', 'motor')
  }
  const { before, after } = holdout
  if (holdout.error !== null || before === null || after === null || !(before > 0)) {
    return verdict('needs-data', 'no-holdout')
  }
  if (after >= before) {
    return verdict('failed', 'worse')
  }
  if (fit.coverage < LOW_COVERAGE) {
    return verdict('needs-data', 'low-coverage')
  }
  if (1 - after / before < VERDICT.minHoldoutGain || before - after < VERDICT.minHoldoutImprovement) {
    return verdict('needs-data', 'small-gain')
  }
  if (!fit.converged) {
    return verdict('needs-data', 'not-converged')
  }
  if (locationMismatch(compass)) {
    return verdict('needs-data', 'location-mismatch')
  }
  return verdict('ready', 'ready')
}

// Boats and rovers stay level, so they are only asked to turn
export function moreDataHint(noun: RunNoun): string {
  return {
    dive: t`Turn in full circles and tilt more on your next dive.`,
    run: t`Turn in full circles on your next run.`,
    log: t`Turn in full circles and tilt more while recording your next log.`,
  }[noun]
}

/* eslint-disable max-len */
function notConvergedHint(noun: RunNoun): string {
  return {
    dive: t`Not applied by default, it keeps its current calibration. The fit did not settle on a result, a longer dive with full circles and more tilt may help.`,
    run: t`Not applied by default, it keeps its current calibration. The fit did not settle on a result, a longer run with full circles may help.`,
    log: t`Not applied by default, it keeps its current calibration. The fit did not settle on a result, a longer log with full circles and more tilt may help.`,
  }[noun]
}

function needsDataHint(noun: RunNoun): string {
  return {
    dive: t`Not applied by default, it keeps its current calibration. To calibrate it, turn in full circles and tilt more on your next dive.`,
    run: t`Not applied by default, it keeps its current calibration. To calibrate it, turn in full circles on your next run.`,
    log: t`Not applied by default, it keeps its current calibration. To calibrate it, turn in full circles and tilt more while recording your next log.`,
  }[noun]
}

function motorHint(noun: RunNoun): string {
  return {
    dive: t`Keeps its current calibration. This dive used motor compensation that can't be undone.`,
    run: t`Keeps its current calibration. This run used motor compensation that can't be undone.`,
    log: t`Keeps its current calibration. This log used motor compensation that can't be undone.`,
  }[noun]
}

function failedHint(noun: RunNoun): string {
  return {
    dive: t`Keeps its current calibration. To calibrate it, use a dive where you turned in full circles and tilted more.`,
    run: t`Keeps its current calibration. To calibrate it, use a run where you turned in full circles.`,
    log: t`Keeps its current calibration. To calibrate it, use a log where the vehicle turned in full circles and tilted more.`,
  }[noun]
}
/* eslint-enable max-len */

// What the pilot confirms to apply a compass that needs more data, null for the others
export function verdictConfirmText({ kind, reason }: CompassVerdict): string | null {
  if (kind !== 'needs-data') {
    return null
  }
  if (reason === 'location-mismatch') {
    return t`The magnetic field in this log doesn't match the location. Check the location, then apply anyway?`
  }
  return t`This compass needs more data. Its calibration may be worse than the current one. Apply it anyway?`
}

// What happens to the compass and how to fix it, null if Ready
export function verdictHint({ kind, reason, detail }: CompassVerdict, noun: RunNoun): string | null {
  if (kind === 'ready') {
    return null
  }
  if (reason === 'not-converged') {
    return notConvergedHint(noun)
  }
  if (reason === 'location-mismatch') {
    return t`The magnetic field in this log doesn't match the location. Check the location, then calibrate again.`
  }
  if (kind === 'needs-data') {
    return needsDataHint(noun)
  }
  switch (reason) {
    case 'out-of-range':
      return t`Keeps its current calibration. The new values are out of the valid range (${detail ?? ''}).`
    case 'motor':
      return motorHint(noun)
    default:
      return failedHint(noun)
  }
}
