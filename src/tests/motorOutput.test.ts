import { describe, expect, test } from 'bun:test'

import { armedAt, throttleSeries } from '../motorOutput'
import type { FitOutputs } from '../types'

function outputs(channels: Record<number, number[]>): FitOutputs {
  return { name: 'RCOU', time: [0, 100, 200, 300, 400], channels }
}

describe('throttle', () => {
  test('of a motor output, from SERVOn_MIN to MAX', () => {
    const series = throttleSeries(outputs({ 1: [1000, 1100, 1500, 1900, 2000] }), { SERVO1_FUNCTION: 33 })
    expect(series?.name).toBe('RCOU')
    expect(series?.time).toEqual([0, 100, 200, 300, 400])
    expect(series?.throttle).toEqual([0, 0, 0.5, 1, 1])
  })

  test('with the output params', () => {
    const params = {
      SERVO2_FUNCTION: 34, SERVO2_MIN: 1000, SERVO2_MAX: 2000,
    }
    expect(throttleSeries(outputs({ 2: [1000, 1250, 1500, 1750, 2000] }), params)?.throttle)
      .toEqual([0, 0.25, 0.5, 0.75, 1])
  })

  test('throttle left and right are reversible around SERVOn_TRIM', () => {
    const params = { SERVO1_FUNCTION: 73, SERVO3_FUNCTION: 74, SERVO3_TRIM: 1400 }
    const series = throttleSeries(outputs({
      1: [1500, 1700, 1300, 1100, 0], 3: [1400, 1400, 1400, 1400, 1900],
    }), params)
    // the highest of both, output 3 has its trim at 1400
    expect(series?.throttle.map((v) => Number(v.toFixed(3)))).toEqual([0, 0.5, 0.5, 1, 1])
  })

  test('throttle is reversible only with CRUISE_SPEED (Rover)', () => {
    const channels = { 1: [1100, 1300, 1500, 1700, 1900] }
    expect(throttleSeries(outputs(channels), { SERVO1_FUNCTION: 70 })?.throttle).toEqual([0, 0.25, 0.5, 0.75, 1])
    expect(throttleSeries(outputs(channels), { SERVO1_FUNCTION: 70, CRUISE_SPEED: 2 })?.throttle)
      .toEqual([1, 0.5, 0, 0.5, 1])
  })

  test('the highest motor output, other outputs are ignored', () => {
    const params = { SERVO1_FUNCTION: 33, SERVO2_FUNCTION: 34, SERVO3_FUNCTION: 1 }
    const series = throttleSeries(outputs({
      1: [1100, 1500, 1100, 1100, 1100], 2: [1100, 1100, 1900, 1100, 1100], 3: [1900, 1900, 1900, 1900, 1900],
    }), params)
    expect(series?.throttle).toEqual([0, 0.5, 1, 0, 0])
  })

  test('a motor output that is not in the outputs was always 0', () => {
    const series = throttleSeries(outputs({ 3: [1900, 1900, 1900, 1900, 1900] }), {
      SERVO1_FUNCTION: 74, SERVO3_FUNCTION: 1,
    })
    expect(series?.throttle).toEqual([0, 0, 0, 0, 0])
  })

  test('none without a motor output or outputs', () => {
    expect(throttleSeries(outputs({ 1: [1900, 1900, 1900, 1900, 1900] }), { SERVO1_FUNCTION: 1 })).toBe(null)
    expect(throttleSeries(outputs({ 1: [1900, 1900, 1900, 1900, 1900] }), {})).toBe(null)
    expect(throttleSeries(null, { SERVO1_FUNCTION: 33 })).toBe(null)
  })
})

describe('armed', () => {
  test('from the changes, before the first one its opposite', () => {
    const arming = { time: [100, 300], armed: [true, false] }
    expect(armedAt(arming, [0, 99, 100, 200, 300, 400])).toEqual([false, false, true, true, false, false])
    expect(armedAt({ time: [100], armed: [false] }, [0, 200])).toEqual([true, false])
  })

  test('unknown without changes', () => {
    expect(armedAt(null, [0, 100])).toBe(null)
    expect(armedAt({ time: [], armed: [] }, [0, 100])).toBe(null)
  })
})
