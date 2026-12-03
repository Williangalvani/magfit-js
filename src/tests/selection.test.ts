import { describe, expect, test } from 'bun:test'

import ParamTimeline from '../paramTimeline'
import {
  bestLog, defaultFitOptions, logScore, partialFitOptions,
} from '../selection'
import type { LogSummary } from '../types'

function summary(compasses: { name: string, numSamples: number, coverage: number, iron?: string | null,
  motor?: string | null, offsets?: string | null }[], error: string | null = null): LogSummary {
  return {
    durationMs: 1000,
    startDate: null,
    firmware: null,
    vehicle: null,
    armed: { wasArmed: false, armedMs: 0 },
    gps: {
      instances: [], bestFix: null, timeTo3dFix: null, maxSats: null, typicalSats: null, bestHdop: null, location: null,
    },
    location: { lat: 0, lon: 0, source: 'GPS' },
    magfit: {
      error,
      current: null,
      compasses: compasses.map((compass) => ({
        name: compass.name,
        numSamples: compass.numSamples,
        coverage: compass.coverage,
        excitation: 0.1,
        currentRange: 0,
        blockers: { offsets: compass.offsets ?? null, scale: compass.offsets ?? null, iron: compass.iron ?? null },
        motorBlocker: compass.motor === undefined ? 'no current' : compass.motor,
      })),
    },
  }
}

describe('logScore', () => {
  test('counts the fits the primary compass allows, coverage breaks ties', () => {
    const full = summary([{
      name: 'MAG[0]', numSamples: 900, coverage: 0.5, motor: null,
    },
    {
      name: 'MAG[1]', numSamples: 100, coverage: 0.9, iron: 'low coverage',
    }])
    expect(logScore(full)).toEqual({
      score: 4.5, fits: ['offsets', 'scale', 'iron', 'motor'], coverage: 0.5, compass: 'MAG[0]',
    })
    const level = summary([{
      name: 'MAG[0]', numSamples: 900, coverage: 0.2, iron: 'low coverage',
    }])
    expect(logScore(level).score).toBeCloseTo(2.2, 10)
  })

  test('is -1 for logs that allow no fit', () => {
    expect(logScore(summary([], 'No compass data')).score).toBe(-1)
    expect(logScore(summary([{
      name: 'MAG[0]', numSamples: 10, coverage: 0.1, offsets: 'few', iron: 'few',
    }])).score).toBe(-1)
  })

  test('bestLog picks the highest score and skips unscanned logs', () => {
    const entries = [
      {
        name: 'level',
        summary: summary([{
          name: 'MAG[0]', numSamples: 900, coverage: 0.25, iron: 'low',
        }]),
      },
      { name: 'unscanned', summary: null },
      { name: 'full', summary: summary([{ name: 'MAG[0]', numSamples: 900, coverage: 0.4 }]) },
      { name: 'fuller', summary: summary([{ name: 'MAG[0]', numSamples: 900, coverage: 0.6 }]) },
    ]
    expect(bestLog(entries)?.name).toBe('fuller')
    expect(bestLog([{ name: 'none', summary: summary([], 'No attitude data') }])).toBe(null)
  })
})

describe('fit options', () => {
  test('iron with motor compensation when the log allows it', () => {
    const full = summary([{
      name: 'MAG[0]', numSamples: 900, coverage: 0.5, motor: null,
    }])
    expect(defaultFitOptions(full)).toEqual({ fitType: 'iron', fitMotor: true, yawSource: 'mag' })
    expect(partialFitOptions(full)).toEqual({ fitType: 'scale', fitMotor: true, yawSource: 'mag' })
  })

  test('only a partial fit without enough coverage for iron', () => {
    const level = summary([{
      name: 'MAG[0]', numSamples: 900, coverage: 0.2, iron: 'low coverage',
    }])
    expect(defaultFitOptions(level)).toBe(null)
    // offsets or scale, the fit picks one
    expect(partialFitOptions(level)).toEqual({ fitType: 'scale', fitMotor: false, yawSource: 'mag' })
    expect(partialFitOptions(summary([], 'No compass data'))).toBe(null)
  })

  test('offsets only when scale is blocked', () => {
    const few = summary([{
      name: 'MAG[0]', numSamples: 900, coverage: 0.2, iron: 'low coverage',
    }])
    few.magfit.compasses[0].blockers.scale = 'Not enough valid samples'
    expect(partialFitOptions(few)).toEqual({ fitType: 'offsets', fitMotor: false, yawSource: 'mag' })
  })
})

describe('ParamTimeline', () => {
  const timeline = new ParamTimeline([[0, 'A', 1], [0, 'B', 5], [100, 'A', 2], [200, 'B', 5], [300, 'A', 3]])

  test('last values and changed params', () => {
    expect(timeline.lastValues).toEqual({ A: 3, B: 5 })
    expect(timeline.changedDuringLog('A')).toBe(true)
    expect(timeline.changedDuringLog('B')).toBe(false)
  })

  test('values in use at each time, the first one before it was logged', () => {
    expect(timeline.valuesAt('A', [-10, 0, 50, 100, 250, 400])).toEqual([1, 1, 1, 2, 2, 3])
    expect(timeline.valuesAt('C', [0])).toBe(null)
  })
})
