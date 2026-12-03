import { describe, expect, test } from 'bun:test'

import {
  CalibrationPlan, planCalibration, PlanChoices, VehicleState,
} from '../apply'
import { computeFit } from '../fit'
import extractFitLog from '../fitData'
import { currentRejectedText } from '../fitText'
import {
  AXES, CALIBRATION_ROWS, calibrationParamName, compassParamName, devIdParamName, externalParamName, orientParamName,
} from '../params'
import { defaultFitOptions, partialFitOptions } from '../selection'
import type { CompassFit, FitResult } from '../types'
import { LogReader, summarizeLog } from '../vendor/tools/parsers/summarizeLog'
import { orientedCompass, orientationSuggestion } from '../verdict'

// ArduRover 4.7 boat on a Navigator, never armed, rolled and pitched by hand (see fixtures/README.md). Slots 1 and
// 2 carry each other's calibration, slot 1 has the wrong orientation and the battery current is a constant -133 A
// with COMPASS_MOTCT 2.
const LOG = 'wilson-boat-2026-12-02.bin'
const DEV_IDS = [1580553, 1245450, 1122353]

// Read at once (bun fetches file: URLs), so no file stays open
async function fileReader(url: URL): Promise<LogReader> {
  const bytes = await (await fetch(url)).arrayBuffer()
  return {
    size: bytes.byteLength,
    read: (start, end) => Promise.resolve(bytes.slice(start, end)),
  }
}

async function fitLog(): Promise<FitResult> {
  const reader = await fileReader(new URL(`./fixtures/${LOG}`, import.meta.url))
  const summary = await summarizeLog(reader, LOG, { fallbackLocation: null })
  if (summary === null || summary.location === null) {
    throw new Error('The log has no location')
  }
  const options = defaultFitOptions(summary) ?? partialFitOptions(summary)
  const log = await extractFitLog(reader, 'dataflash', {})
  if (options === null || log === null) {
    throw new Error('The log can not be fitted')
  }
  return computeFit(LOG, log, summary.location, options, summary.vehicle ?? null)
}

const result = await fitLog()
const CHOICES: PlanChoices = { excluded: [], orientation: { 1: 'change' } }

// The vehicle the log was recorded on, as it was at the end of the log
function vehicle(params: Record<string, number | undefined> = result.logParams): VehicleState {
  return { armed: false, rebootPending: false, params: { ...params } }
}

// The vehicle after the firmware swapped slots 1 and 2 at boot, moving their params with them
function swappedVehicle(): VehicleState {
  const params: Record<string, number | undefined> = { ...result.logParams }
  const names = (slot: number): string[] => [
    ...CALIBRATION_ROWS.map(({ key }) => calibrationParamName(key, slot)),
    devIdParamName(slot), orientParamName(slot), externalParamName(slot), compassParamName('USE', slot),
    `COMPASS_PRIO${slot}_ID`,
  ]
  const [first, second] = [names(1), names(2)]
  first.forEach((name, i) => {
    params[name] = result.logParams[second[i]]
    params[second[i]] = result.logParams[name]
  })
  return vehicle(params)
}

function written(plan: CalibrationPlan): Record<string, number> {
  return Object.fromEntries(plan.writes.map(({ name, value }) => [name, value]))
}

function rowValues(plan: CalibrationPlan, pattern: RegExp): Record<string, number> {
  return Object.fromEntries(plan.rows.filter(({ name }) => pattern.test(name))
    .map(({ name, value }) => [name, value]))
}

// Of each compass, slot 1 fitted for the suggested orientation
function applied(): CompassFit[] {
  return result.compasses.map((compass) => orientedCompass(compass, compass.instance === 1 ? 'change' : 'keep'))
}

describe('the boat log with a bad calibration', () => {
  test('the vehicle has the params the plan needs', () => {
    expect(result.hasParams).toBe(true)
    expect(result.compasses.map(({ instance }) => instance)).toEqual([1, 2, 3])
    DEV_IDS.forEach((devId, i) => {
      const slot = i + 1
      expect(result.logParams[devIdParamName(slot)]).toBe(devId)
      expect(result.logParams[`COMPASS_PRIO${slot}_ID`]).toBe(devId)
      for (const name of [compassParamName('USE', slot), orientParamName(slot), externalParamName(slot)]) {
        expect(result.logParams[name]).not.toBeUndefined()
      }
      for (const axis of AXES) {
        expect(Math.abs(result.logParams[calibrationParamName(`MOT_${axis}`, slot)] ?? 0)).toBeGreaterThan(0)
      }
    })
    expect(result.logParams.COMPASS_MOTCT).toBe(2)
  })

  test('finds the wrong slot 1 orientation', () => {
    expect(result.compasses.map(orientationSuggestion)).toEqual([8, null, null])
    expect(result.compasses[0].reoriented?.rotation).toBe(8)
  })

  test('fits offsets and scale, without motor compensation or iron', () => {
    const expected = [
      { offsets: [-469.48, 435.40, 272.43], scale: 1.0721 },
      { offsets: [-209.08, 188.09, 174.80], scale: 1.0940 },
      { offsets: [-4.72, -5.89, 7.85], scale: 1.2159 },
    ]
    applied().forEach(({ options, fit }, i) => {
      expect(options.fitType).toBe('scale')
      expect(options.fitMotor).toBe(false)
      if (!fit.ok) {
        throw new Error(fit.message)
      }
      expect(fit.valid).toBe(true)
      fit.cal.offsets.forEach((offset, axis) => {
        expect(Math.abs(offset - expected[i].offsets[axis])).toBeLessThan(0.5)
      })
      expect(Math.abs(fit.cal.scale - expected[i].scale)).toBeLessThan(0.002)
      expect(fit.cal.diagonals).toEqual([1, 1, 1])
      expect(fit.cal.offDiagonals).toEqual([0, 0, 0])
      expect(fit.cal.motor).toEqual([0, 0, 0])
    })
  })

  test('the errors before and after', () => {
    const expected = [[1533.6, 22.7], [406.1, 17.4], [33.0, 14.7]]
    applied().forEach(({ before, after }, i) => {
      expect(Math.abs((before ?? Number.NaN) - expected[i][0])).toBeLessThan(0.5)
      expect(Math.abs((after ?? Number.NaN) - expected[i][1])).toBeLessThan(0.5)
    })
  })

  test('rejects the battery current', () => {
    expect(result.currentCheck?.usable).toBe(false)
    expect(result.currentCheck?.fault).toBe(true)
    expect(result.currentCheck?.reasons).toEqual([
      'negative (median -133.0 A)',
      'the motor output was zero for the whole log',
      '133.0 A with the motors off',
    ])
  })

  describe('the plan', () => {
    const plan = planCalibration(result, vehicle(), CHOICES)
    const writes = written(plan)

    test('applies every compass', () => {
      expect(plan.blockers).toEqual([])
      expect(plan.applied).toEqual([1, 2, 3])
      expect(plan.slotMap.map(({ instance, slot }) => [instance, slot])).toEqual([[1, 1], [2, 2], [3, 3]])
    })

    test('turns motor compensation off', () => {
      expect(writes.COMPASS_MOTCT).toBe(0)
      expect(plan.motorFitted).toBe(false)
      // all of them were on in the log
      for (let slot = 1; slot <= 3; slot += 1) {
        for (const axis of AXES) {
          expect(writes[calibrationParamName(`MOT_${axis}`, slot)]).toBe(0)
        }
      }
      expect(plan.warnings).toContain(currentRejectedText(result.currentCheck))
    })

    test('changes the slot 1 orientation, which needs a reboot', () => {
      expect(writes.COMPASS_ORIENT).toBe(8)
      expect(writes.COMPASS_ORIENT2).toBeUndefined()
      expect(writes.COMPASS_ORIENT3).toBeUndefined()
      expect(Object.keys(writes).filter((name) => /EXTERN/.test(name))).toEqual([])
      expect(plan.rebootRequired).toBe(true)
      expect(writes.COMPASS_OFS_X).toBeCloseTo(-469.48, 0)
    })

    test('keeps the priorities and use flags', () => {
      expect(rowValues(plan, /PRIO/)).toEqual({
        COMPASS_PRIO1_ID: 1580553, COMPASS_PRIO2_ID: 1245450, COMPASS_PRIO3_ID: 1122353,
      })
      expect(rowValues(plan, /_USE/)).toEqual({ COMPASS_USE: 1, COMPASS_USE2: 1, COMPASS_USE3: 1 })
      expect(Object.keys(writes).filter((name) => /PRIO|_USE/.test(name))).toEqual([])
    })

    test('warns about the slot 3 scale', () => {
      expect(plan.warnings).toContainEqual(expect.stringContaining('Compass 3: the scale 1.216 is outside the usual'))
    })
  })

  test('applies to the other slots when the vehicle swapped slots 1 and 2', () => {
    const plan = planCalibration(result, swappedVehicle(), CHOICES)
    expect(plan.blockers).toEqual([])
    expect(plan.slotMap.map(({ instance, slot }) => [instance, slot])).toEqual([[1, 2], [2, 1], [3, 3]])
    const writes = written(plan)
    expect(writes.COMPASS_ORIENT2).toBe(8)
    expect(writes.COMPASS_ORIENT).toBeUndefined()
    expect(writes.COMPASS_OFS2_X).toBeCloseTo(-469.48, 0)
    expect(writes.COMPASS_OFS_X).toBeCloseTo(-209.08, 0)
    expect(Object.keys(writes).filter((name) => /PRIO|_USE/.test(name))).toEqual([])
  })

  test('refuses when a compass is missing', () => {
    const plan = planCalibration(result, vehicle({ ...result.logParams, COMPASS_DEV_ID3: 0 }), CHOICES)
    expect(plan.blockerCodes).toContain('dev-id-changed')
    expect(plan.writes.length).toBeGreaterThan(0)
  })
})
