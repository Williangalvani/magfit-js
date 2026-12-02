import { describe, expect, test } from 'bun:test'

import { fitBoundedIron } from '../boundedFit'
import type { Calibration, Field } from '../types'
import {
  expectedFromYaw, fitCalibration, rangeViolations, removeCalibration,
} from '../vendor/tools/magfit'

type Vector = [number, number, number]

const EARTH_FIELD: Vector = [226.8, 48.2, -520.7]

const TRUE_CAL: Calibration = {
  offsets: [120, -85, 240],
  diagonals: [1.04, 0.97, 0.99],
  offDiagonals: [0.03, -0.02, 0.015],
  scale: 1,
  motor: [2.5, -1.2, 4.0],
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

interface Flight {
  raw: Field
  roll: number[]
  pitch: number[]
  yaw: number[]
  current: number[]
}

// Varied attitude, the raw field that cal corrects to the expected one (plus noise) and the battery current
function flight(cal: Calibration, { n = 1500, noise = 2, seed = 1 } = {}): Flight {
  const random = makeRandom(seed)
  const roll: number[] = []
  const pitch: number[] = []
  const yaw: number[] = []
  const current: number[] = []
  for (let i = 0; i < n; i += 1) {
    roll.push((random() * 2 - 1) * Math.PI / 3)
    pitch.push((random() * 2 - 1) * Math.PI / 3)
    yaw.push((random() * 2 - 1) * Math.PI)
    current.push(5 + 25 * Math.abs(Math.sin(i / 50)))
  }
  const expected = expectedFromYaw(EARTH_FIELD, roll, pitch, yaw)
  const measured = {
    x: expected.x.map((v) => v + noise * gaussian(random)),
    y: expected.y.map((v) => v + noise * gaussian(random)),
    z: expected.z.map((v) => v + noise * gaussian(random)),
  }
  const motorOffsets = {
    x: current.map((a) => a * cal.motor[0]),
    y: current.map((a) => a * cal.motor[1]),
    z: current.map((a) => a * cal.motor[2]),
  }
  const raw = removeCalibration(measured, { ...cal, motorOffsets }) as Field
  return {
    raw, roll, pitch, yaw, current,
  }
}

function expectClose(actual: number[], expected: number[], tolerance: number): void {
  actual.forEach((value, i) => expect(Math.abs(value - expected[i])).toBeLessThan(tolerance))
}

describe('fitBoundedIron', () => {
  test('recovers an in range calibration with the cost of the unconstrained fit', () => {
    for (const yawSource of ['mag', 'att'] as const) {
      const data = flight(TRUE_CAL)
      const input = {
        ...data, earthField: EARTH_FIELD, yawSource, fitMotor: true,
      }
      const unconstrained = fitCalibration({ ...input, fitType: 'iron' })
      const bounded = fitBoundedIron(input)
      expect(unconstrained.ok && bounded.ok).toBe(true)
      if (!bounded.ok || !unconstrained.ok) {
        return
      }
      expect(bounded.valid).toBe(true)
      expect(bounded.violations).toEqual([])
      expect(bounded.atBounds).toEqual([])
      expect(bounded.converged).toBe(true)
      expect(bounded.cal.scale).toBe(1)
      expectClose(bounded.cal.offsets, TRUE_CAL.offsets, 3)
      expectClose(bounded.cal.diagonals, TRUE_CAL.diagonals, 0.01)
      expectClose(bounded.cal.offDiagonals, TRUE_CAL.offDiagonals, 0.01)
      expectClose(bounded.cal.motor, TRUE_CAL.motor, 0.2)
      expect(bounded.numSamples).toBe(unconstrained.numSamples)
      expect(Math.abs(bounded.rmsError / unconstrained.rmsError - 1)).toBeLessThan(0.01)
    }
  })

  test('the same from the unconstrained fit as a start', () => {
    const data = flight(TRUE_CAL)
    const input = { ...data, earthField: EARTH_FIELD, fitMotor: true }
    const unconstrained = fitCalibration({ ...input, fitType: 'iron' })
    const fromIdentity = fitBoundedIron(input)
    const fromFit = fitBoundedIron({ ...input, starts: unconstrained.ok ? [unconstrained.cal] : [] })
    expect(fromIdentity.ok && fromFit.ok).toBe(true)
    if (fromIdentity.ok && fromFit.ok) {
      expect(Math.abs(fromFit.rmsError / fromIdentity.rmsError - 1)).toBeLessThan(1e-6)
    }
  })

  test('stays strictly in range when the data want an out of range calibration', () => {
    const outOfRange: Calibration = { ...TRUE_CAL, diagonals: [1.02, 0.98, 0.5], motor: [0, 0, 0] }
    const data = flight(outOfRange)
    const input = { ...data, earthField: EARTH_FIELD }
    const unconstrained = fitCalibration({ ...input, fitType: 'iron' })
    expect(unconstrained.ok).toBe(true)
    if (!unconstrained.ok) {
      return
    }
    expect(unconstrained.valid).toBe(false)
    const bounded = fitBoundedIron({ ...input, starts: [unconstrained.cal] })
    expect(bounded.ok).toBe(true)
    if (!bounded.ok) {
      return
    }
    expect(rangeViolations(bounded.cal)).toEqual([])
    expect(bounded.valid).toBe(true)
    expect(bounded.atBounds).toContain('DIA_Z')
    expect(bounded.cal.diagonals[2]).toBeGreaterThan(0.8)
    expect(bounded.cal.diagonals[2]).toBeLessThan(0.801)
    expect(bounded.cal.motor).toEqual([0, 0, 0])
    expect(bounded.rmsError).toBeGreaterThan(2 * unconstrained.rmsError)
  })

  test('fails like fitCalibration when iron is not observable', () => {
    const data = flight(TRUE_CAL)
    const level = { ...data, roll: data.roll.map(() => 0), pitch: data.pitch.map(() => 0) }
    const bounded = fitBoundedIron({ ...level, earthField: EARTH_FIELD })
    expect(bounded.ok).toBe(false)
    const withoutCurrent = {
      ...data, earthField: EARTH_FIELD, fitMotor: true, current: null,
    }
    expect(fitBoundedIron(withoutCurrent).ok).toBe(false)
  })

  test('is deterministic and fast for 4000 samples', () => {
    const data = flight({ ...TRUE_CAL, diagonals: [1.3, 0.9, 1.0] }, { n: 6000, seed: 3 })
    const input = {
      ...data, earthField: EARTH_FIELD, fitMotor: true, maxSamples: 4000,
    }
    const unconstrained = fitCalibration({ ...input, fitType: 'iron' })
    const starts = unconstrained.ok ? [unconstrained.cal] : []
    const start = performance.now()
    const first = fitBoundedIron({ ...input, starts })
    const elapsed = performance.now() - start
    expect(first.ok).toBe(true)
    expect(fitBoundedIron({ ...input, starts })).toEqual(first)
    expect(elapsed).toBeLessThan(500)
  })
})
