import type { FitResult } from './types'

// Below this attitude coverage (nearly level logs) a partial fit matches the
// log well, but the horizontal offsets are poorly determined
export const LOW_COVERAGE = 0.15

// Lowest coverage of the applied partial fits, if below LOW_COVERAGE
export function lowCoverage(result: FitResult, applied: number[]): number | null {
  let lowest: number | null = null
  for (const { instance, options, fit } of result.compasses) {
    if (fit.ok && options.fitType !== 'iron' && applied.includes(instance) && fit.coverage < LOW_COVERAGE) {
      lowest = lowest === null ? fit.coverage : Math.min(lowest, fit.coverage)
    }
  }
  return lowest
}
