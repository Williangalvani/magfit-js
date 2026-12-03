import type { FitOptions, FitType, LogSummary } from './types'
import type { CompassSuitability } from './vendor/tools/logSummary'

// Bump when the summaries change, so the cached ones of older versions are not used
export const SUMMARY_VERSION = 2

// The compass a log is judged by: the one with the most samples, as the
// UAVLogViewer log browser does
export function primaryCompass(summary: LogSummary): CompassSuitability | null {
  let best: CompassSuitability | null = null
  for (const compass of summary.magfit.compasses) {
    if (best === null || compass.numSamples > best.numSamples) {
      best = compass
    }
  }
  return best
}

export type FitKind = FitType | 'motor'

export interface LogScore {
  // Fits the primary compass allows plus its coverage, -1 if none
  score: number
  fits: FitKind[]
  coverage: number
  compass: string | null
}

// The log browser's MAGFit column (number of fits the data allows), with the
// attitude coverage breaking ties
export function logScore(summary: LogSummary): LogScore {
  const compass = primaryCompass(summary)
  if (summary.magfit.error !== null || compass === null) {
    return {
      score: -1, fits: [], coverage: 0, compass: null,
    }
  }
  const fits: FitKind[] = (['offsets', 'scale', 'iron'] as FitType[]).filter((type) => compass.blockers[type] === null)
  if (compass.motorBlocker === null) {
    fits.push('motor')
  }
  const coverage = Number.isFinite(compass.coverage) ? compass.coverage : 0
  return {
    score: fits.length === 0 ? -1 : fits.length + coverage, fits, coverage, compass: compass.name,
  }
}

export function bestLog<T extends { summary: LogSummary | null }>(entries: T[]): T | null {
  let best: T | null = null
  let bestScore = -1
  for (const entry of entries) {
    const score = entry.summary ? logScore(entry.summary).score : -1
    if (score > bestScore) {
      best = entry
      bestScore = score
    }
  }
  return best
}

// The full (iron) calibration if the log allows it, null if it only allows a
// partial one. Motor compensation when the battery current varies enough, and
// the compass heading as expected yaw (MagFitTool's default, it doesn't depend
// on the EKF yaw, which is itself estimated from the compass).
export function defaultFitOptions(summary: LogSummary): FitOptions | null {
  const compass = primaryCompass(summary)
  if (compass === null || compass.blockers.iron !== null) {
    return null
  }
  return { fitType: 'iron', fitMotor: compass.motorBlocker === null, yawSource: 'mag' }
}

// Offsets, or offsets and scale if the log allows scale (the fit picks one of them), for logs without enough
// coverage for iron
export function partialFitOptions(summary: LogSummary): FitOptions | null {
  const compass = primaryCompass(summary)
  const fitType = (['scale', 'offsets'] as FitType[]).find((type) => compass?.blockers[type] === null)
  if (!compass || fitType === undefined) {
    return null
  }
  return { fitType, fitMotor: compass.motorBlocker === null, yawSource: 'mag' }
}
