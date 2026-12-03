import { Buffer } from 'buffer'
import { describe, expect, test } from 'bun:test'

import { computeFit } from '../fit'
import extractFitLog from '../fitData'
import httpRangeReader, { RANGE_TIMEOUT_MS, RANGE_TIMEOUT_MS_PER_MIB, rangeTimeout } from '../httpReader'
import { logScore } from '../selection'
import type {
  Calibration, CompassFit, Field, FitLog, LogSummary,
} from '../types'
import { mavlink20, MAVLink20Processor } from '../vendor/libs/mavlink'
import { earthFieldNED } from '../vendor/mavextra/earthfield'
import {
  applyCalibration, expectedFromYaw, INTERNAL_ORIENTATION_COST_RATIO, ORIENTATION_COST_RATIO, removeCalibration,
  reorientField,
} from '../vendor/tools/magfit'
import { summarizeLog } from '../vendor/tools/parsers/summarizeLog'
import { bufferReader, FORMATS, writerWith } from './dataflashWriter'

const LAT = -35.3632621
const LON = 149.1652374
const DEG = 180 / Math.PI
const EARTH_FIELD = earthFieldNED(LAT, LON) as [number, number, number]

const TRUE_CAL: Calibration = {
  offsets: [120, -85, 240],
  diagonals: [1.04, 0.97, 0.99],
  offDiagonals: [0.03, -0.02, 0.015],
  scale: 1,
  motor: [2.5, -1.2, 4.0],
}

// The calibration the vehicle was using when the log was recorded
const OLD_CAL: Calibration = {
  offsets: [20, 30, -40],
  diagonals: [1, 1, 1],
  offDiagonals: [0, 0, 0],
  scale: 1,
  motor: [0, 0, 0],
}

function makeRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
}

// A flight with varied attitude at 10 Hz, the field the vehicle logged with
// OLD_CAL for a sensor that TRUE_CAL corrects, and the battery current
interface Flight {
  time: number[]
  roll: number[]
  pitch: number[]
  yaw: number[]
  current: number[]
  logged: Field
}

function flight(maxTilt = 60, n = 1500): Flight {
  const random = makeRandom(7)
  const time: number[] = []
  const roll: number[] = []
  const pitch: number[] = []
  const yaw: number[] = []
  const current: number[] = []
  for (let i = 0; i < n; i += 1) {
    time.push(1000 + i * 100)
    roll.push((random() * 2 - 1) * maxTilt / DEG)
    pitch.push((random() * 2 - 1) * maxTilt / DEG)
    yaw.push((random() * 2 - 1) * Math.PI)
    current.push(5 + 20 * Math.abs(Math.sin(i / 40)))
  }
  const expected = expectedFromYaw(EARTH_FIELD, roll, pitch, yaw)
  const motorOffsets = {
    x: current.map((a) => a * TRUE_CAL.motor[0]),
    y: current.map((a) => a * TRUE_CAL.motor[1]),
    z: current.map((a) => a * TRUE_CAL.motor[2]),
  }
  const raw = removeCalibration(expected, { ...TRUE_CAL, motorOffsets })!
  const logged = applyCalibration(raw, OLD_CAL)
  return {
    time, roll, pitch, yaw, current, logged,
  }
}

const OLD_PARAMS: Record<string, number> = {
  COMPASS_OFS_X: OLD_CAL.offsets[0],
  COMPASS_OFS_Y: OLD_CAL.offsets[1],
  COMPASS_OFS_Z: OLD_CAL.offsets[2],
  COMPASS_DIA_X: 1,
  COMPASS_DIA_Y: 1,
  COMPASS_DIA_Z: 1,
  COMPASS_ODI_X: 0,
  COMPASS_ODI_Y: 0,
  COMPASS_ODI_Z: 0,
  COMPASS_SCALE: 1,
  COMPASS_MOT_X: 0,
  COMPASS_MOT_Y: 0,
  COMPASS_MOT_Z: 0,
  COMPASS_MOTCT: 0,
  COMPASS_ORIENT: 0,
  COMPASS_EXTERNAL: 1,
  COMPASS_DEV_ID: 97539,
}

function dataflashLog(maxTilt = 60): ArrayBuffer {
  const writer = writerWith({ ...FORMATS, PARM: ['QNff', 'TimeUS,Name,Value,Default'] })
  for (const [Name, Value] of Object.entries(OLD_PARAMS)) {
    writer.write('PARM', { TimeUS: 500000, Name, Value })
  }
  const data = flight(maxTilt)
  data.time.forEach((t, i) => {
    const TimeUS = t * 1000
    writer.write('ATT', {
      TimeUS, Roll: data.roll[i] * DEG, Pitch: data.pitch[i] * DEG, Yaw: data.yaw[i] * DEG,
    })
    writer.write('MAG', {
      TimeUS,
      I: 0,
      MagX: Math.round(data.logged.x[i]),
      MagY: Math.round(data.logged.y[i]),
      MagZ: Math.round(data.logged.z[i]),
      OfsX: OLD_CAL.offsets[0],
      OfsY: OLD_CAL.offsets[1],
      OfsZ: OLD_CAL.offsets[2],
    })
    writer.write('BAT', { TimeUS, Inst: 0, Curr: data.current[i] })
    if (i % 2 === 0) {
      writer.write('GPS', {
        TimeUS, I: 0, Status: 3, NSats: 12, HDop: 0.8, Lat: Math.round(LAT * 1e7), Lng: Math.round(LON * 1e7),
      })
    }
  })
  return writer.toArrayBuffer()
}

function expectCloseTo(actual: number[], expected: number[], tolerance: number): void {
  actual.forEach((value, i) => expect(Math.abs(value - expected[i])).toBeLessThan(tolerance))
}

describe('dataflash log', () => {
  const buffer = dataflashLog()

  test('the vendored summary allows every fit', async () => {
    const summary = await summarizeLog(bufferReader(buffer), 'flight.BIN') as LogSummary
    expect(summary.magfit.error).toBe(null)
    expect(summary.location?.source).toBe('GPS')
    const score = logScore(summary)
    expect(score.fits).toEqual(['offsets', 'scale', 'iron', 'motor'])
    expect(score.score).toBeGreaterThan(4)
    expect(score.compass).toBe('MAG[0]')
  })

  test('extracts compass, attitude, current and params', async () => {
    const log = await extractFitLog(bufferReader(buffer), 'dataflash') as FitLog
    expect(log.compasses.map((compass) => [compass.name, compass.instance])).toEqual([['MAG[0]', 1]])
    expect(log.compasses[0].time.length).toBe(1500)
    expect(log.compasses[0].offsets?.x[0]).toBe(OLD_CAL.offsets[0])
    expect(log.compasses[0].motor?.x[0]).toBe(0)
    expect(log.attitude?.time.length).toBe(1500)
    expect(log.battery?.name).toBe('BAT.Curr')
    expect(log.params.length).toBe(Object.keys(OLD_PARAMS).length)
  })

  test('extraction does not depend on the chunk size', async () => {
    const log = await extractFitLog(bufferReader(buffer), 'dataflash')
    expect(await extractFitLog(bufferReader(buffer), 'dataflash', { chunkSize: 1000 })).toEqual(log)
  })

  test('fits the true calibration with the logged one removed', async () => {
    const log = await extractFitLog(bufferReader(buffer), 'dataflash') as FitLog
    const location = { lat: LAT, lon: LON, source: 'GPS' }
    const result = computeFit('/logs/flight.BIN', log, location, {
      fitType: 'iron', fitMotor: true, yawSource: 'mag',
    })
    expect(result.hasParams).toBe(true)
    expect(result.logParams.COMPASS_DEV_ID).toBe(97539)
    const [compass] = result.compasses
    expect(compass.fit.ok).toBe(true)
    if (!compass.fit.ok) {
      return
    }
    expect(compass.fit.valid).toBe(true)
    const { cal } = compass.fit
    expectCloseTo(cal.offsets, TRUE_CAL.offsets, 3)
    expectCloseTo(cal.diagonals.map((v) => v * cal.scale), TRUE_CAL.diagonals, 0.01)
    expectCloseTo(cal.offDiagonals.map((v) => v * cal.scale), TRUE_CAL.offDiagonals, 0.01)
    expectCloseTo(cal.motor, TRUE_CAL.motor, 0.2)
    expect(compass.before).toBeGreaterThan(20)
    expect(compass.after).toBeLessThan(2)
    expect(compass.logCalibration.offsets).toEqual(OLD_CAL.offsets)
    expect(compass.orientationCheck.checked).toBe(true)
    if (compass.orientationCheck.checked) {
      expect(compass.orientationCheck.correct).toBe(true)
      expect(compass.orientationCheck.suggestion).toBe(null)
    }
  })

  test('a level log blocks iron but allows offsets', async () => {
    const summary = await summarizeLog(bufferReader(dataflashLog(3)), 'level.BIN') as LogSummary
    const score = logScore(summary)
    expect(score.fits).not.toContain('iron')
    expect(score.fits).toContain('offsets')
  })
})

// 8 byte big endian timestamp in us, then the packet
describe('orientation check', () => {
  const LOCATION = { lat: LAT, lon: LON, source: 'GPS' }
  const OPTIONS = { fitType: 'offsets', fitMotor: false, yawSource: 'mag' } as const
  const OFFSETS = [60, -40, 90]

  // A compass whose field needs rotation mounted, logged with the firmware rotating it by applied
  function orientedLog(mounted: number, applied: number, params: Record<string, number>): FitLog {
    const data = flight()
    const expected = expectedFromYaw(EARTH_FIELD, data.roll, data.pitch, data.yaw)
    const raw = {
      x: expected.x.map((v) => v - OFFSETS[0]),
      y: expected.y.map((v) => v - OFFSETS[1]),
      z: expected.z.map((v) => v - OFFSETS[2]),
    }
    const logParams: Record<string, number> = {
      ...OLD_PARAMS, COMPASS_OFS_X: 0, COMPASS_OFS_Y: 0, COMPASS_OFS_Z: 0, ...params,
    }
    return {
      kind: 'dataflash',
      compasses: [{
        name: 'MAG[0]',
        instance: 1,
        time: data.time,
        field: reorientField(raw, mounted, applied) as Field,
        offsets: null,
        motor: null,
      }],
      attitude: {
        time: data.time, roll: data.roll, pitch: data.pitch, yaw: data.yaw,
      },
      battery: null,
      outputs: null,
      arming: null,
      params: Object.entries(logParams).map(([name, value]) => [0, name, value]),
    }
  }

  test('an internal compass is checked against the board rotation, on strong evidence', () => {
    const params = { COMPASS_EXTERNAL: 0, COMPASS_ORIENT: 0, AHRS_ORIENTATION: 0 }
    const result = computeFit('/logs/internal.BIN', orientedLog(8, 0, params), LOCATION, OPTIONS)
    expect(result.logParams.AHRS_ORIENTATION).toBe(0)
    const [compass] = result.compasses
    expect(compass.orientation).toEqual({
      orientationName: 'COMPASS_ORIENT',
      externalName: 'COMPASS_EXTERNAL',
      orientation: 0,
      external: false,
      rotation: 0,
      rotationParam: 'AHRS_ORIENTATION',
    })
    const check = compass.orientationCheck
    expect(check.checked).toBe(true)
    if (check.checked) {
      expect(check.orientation).toBe(0)
      expect(check.minCostRatio).toBe(INTERNAL_ORIENTATION_COST_RATIO)
      expect(check.costRatio).toBeGreaterThan(INTERNAL_ORIENTATION_COST_RATIO)
      expect(check.suggestion).toBe(8)
    }
  })

  test('COMPASS_ORIENTx of an internal compass is not used', () => {
    const params = { COMPASS_EXTERNAL: 0, COMPASS_ORIENT: 12, AHRS_ORIENTATION: 8 }
    const result = computeFit('/logs/board.BIN', orientedLog(8, 8, params), LOCATION, OPTIONS)
    expect(result.logParams.AHRS_ORIENTATION).toBe(8)
    const [compass] = result.compasses
    expect(compass.orientation?.rotation).toBe(8)
    const check = compass.orientationCheck
    expect(check.checked).toBe(true)
    if (check.checked) {
      expect(check.orientation).toBe(8)
      expect(check.correct).toBe(true)
      expect(check.suggestion).toBe(null)
    }
  })

  test('an external compass is checked against COMPASS_ORIENTx', () => {
    const params = { COMPASS_EXTERNAL: 1, COMPASS_ORIENT: 12, AHRS_ORIENTATION: 8 }
    const [compass] = computeFit('/logs/external.BIN', orientedLog(8, 12, params), LOCATION, OPTIONS).compasses
    expect(compass.orientation).toMatchObject({ rotation: 12, rotationParam: 'COMPASS_ORIENT' })
    const check = compass.orientationCheck
    expect(check.checked).toBe(true)
    if (check.checked) {
      expect(check.orientation).toBe(12)
      expect(check.minCostRatio).toBe(ORIENTATION_COST_RATIO)
      expect(check.suggestion).toBe(8)
    }
  })

  // with the logged orientation the field can't be fitted, with the suggested one the calibration is recovered
  function expectReoriented(compass: CompassFit, rotation: number): void {
    const { reoriented } = compass
    expect(reoriented?.rotation).toBe(rotation)
    expect(reoriented?.fit.ok).toBe(true)
    if (!reoriented?.fit.ok) {
      return
    }
    expectCloseTo(reoriented.fit.cal.offsets, OFFSETS, 1)
    expect(reoriented.options).toEqual(compass.options)
    // of the logged field, weighted by the bins of the rotated raw field
    expect(reoriented.before).toBeGreaterThan(100)
    expect(compass.after).toBeGreaterThan(100)
    expect(reoriented.after).toBeLessThan(2)
    expect(reoriented.holdout.error).toBe(null)
    expect(reoriented.holdout.after).toBeLessThan(2)
    expect(reoriented.fieldCheck?.strengthRatio).toBeCloseTo(1, 2)
  }

  test('an external compass is fitted again for the suggested orientation', () => {
    const params = { COMPASS_EXTERNAL: 1, COMPASS_ORIENT: 12, AHRS_ORIENTATION: 8 }
    const [compass] = computeFit('/logs/external.BIN', orientedLog(8, 12, params), LOCATION, OPTIONS).compasses
    expectReoriented(compass, 8)
  })

  test('an internal compass is fitted again for the suggested orientation instead of the board one', () => {
    const params = { COMPASS_EXTERNAL: 0, COMPASS_ORIENT: 0, AHRS_ORIENTATION: 4 }
    const [compass] = computeFit('/logs/internal.BIN', orientedLog(8, 4, params), LOCATION, OPTIONS).compasses
    expect(compass.orientation?.rotation).toBe(4)
    expectReoriented(compass, 8)
  })

  test('with the same choice of fit', () => {
    const params = { COMPASS_EXTERNAL: 1, COMPASS_ORIENT: 12, AHRS_ORIENTATION: 0 }
    const options = { ...OPTIONS, fitType: 'scale' } as const
    const [compass] = computeFit('/logs/scale.BIN', orientedLog(8, 12, params), LOCATION, options).compasses
    expectReoriented(compass, 8)
    const { reoriented } = compass
    expect(reoriented?.fit.ok && reoriented.fit.candidates?.map(({ fitType }) => fitType)).toEqual(['offsets', 'scale'])
  })

  test('none without a suggestion', () => {
    const params = { COMPASS_EXTERNAL: 1, COMPASS_ORIENT: 8, AHRS_ORIENTATION: 0 }
    const [compass] = computeFit('/logs/right.BIN', orientedLog(8, 8, params), LOCATION, OPTIONS).compasses
    expect(compass.orientationCheck.checked && compass.orientationCheck.suggestion).toBe(null)
    expect(compass.reoriented).toBe(null)
  })

  test('not checked if the rotation the firmware applied changed during the log', () => {
    const params = { COMPASS_EXTERNAL: 0, COMPASS_ORIENT: 0, AHRS_ORIENTATION: 0 }
    const log = orientedLog(8, 0, params)
    log.params.push([10000, 'AHRS_ORIENTATION', 2])
    const [internal] = computeFit('/logs/changed.BIN', log, LOCATION, OPTIONS).compasses
    expect(internal.orientationCheck).toEqual({ checked: false, message: 'AHRS_ORIENTATION changed during the log' })

    const external = orientedLog(8, 12, { COMPASS_EXTERNAL: 1, COMPASS_ORIENT: 12, AHRS_ORIENTATION: 0 })
    external.params.push([10000, 'AHRS_ORIENTATION', 2])
    const [compass] = computeFit('/logs/external.BIN', external, LOCATION, OPTIONS).compasses
    expect(compass.orientationCheck.checked && compass.orientationCheck.suggestion).toBe(8)
  })
})

function tlogPacket(processor: MAVLink20Processor, timeUs: number, name: string, ...args: unknown[]): Uint8Array {
  const Message = mavlink20.messages[name]
  const packet = Uint8Array.from(new Message(...args).pack(processor))
  const out = new Uint8Array(8 + packet.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, Math.floor(timeUs / 4294967296))
  view.setUint32(4, timeUs % 4294967296)
  out.set(packet, 8)
  return out
}

const MAV_TYPE_SUBMARINE = 12
const MAV_AUTOPILOT_ARDUPILOTMEGA = 3
const MAV_AUTOPILOT_INVALID = 8

// otherVehicle: a second autopilot (system 2) and a GCS in the same tlog, 50 ms after each sample of the first
function tlog(otherVehicle = false): ArrayBuffer {
  const processor = new MAVLink20Processor(null, 1, 1)
  const other = new MAVLink20Processor(null, 2, 1)
  const gcs = new MAVLink20Processor(null, 255, 190)
  const parts: Uint8Array[] = []
  const start = 1700000000e6
  if (otherVehicle) {
    parts.push(tlogPacket(gcs, start, 'heartbeat', 6, MAV_AUTOPILOT_INVALID, 0, 0, 0, 3))
    parts.push(tlogPacket(processor, start, 'heartbeat', MAV_TYPE_SUBMARINE, MAV_AUTOPILOT_ARDUPILOTMEGA, 0, 0, 0, 3))
    parts.push(tlogPacket(other, start, 'heartbeat', MAV_TYPE_SUBMARINE, MAV_AUTOPILOT_ARDUPILOTMEGA, 0, 0, 0, 3))
  }
  Object.entries(OLD_PARAMS).forEach(([name, value], index) => {
    parts.push(tlogPacket(processor, start, 'param_value', name, value, 9, 20, index))
  })
  const data = flight()
  data.time.forEach((t, i) => {
    const timeUs = start + t * 1000
    const [x, y, z] = [data.logged.x[i], data.logged.y[i], data.logged.z[i]].map(Math.round)
    parts.push(tlogPacket(processor, timeUs, 'attitude', t, data.roll[i], data.pitch[i], data.yaw[i], 0, 0, 0))
    parts.push(tlogPacket(processor, timeUs, 'raw_imu', 0, 0, 0, 0, 0, 0, 0, x, y, z, 0, 0))
    if (otherVehicle) {
      parts.push(tlogPacket(other, timeUs + 50000, 'attitude', t + 50, 0, 0, 0, 0, 0, 0))
      parts.push(tlogPacket(other, timeUs + 50000, 'raw_imu', 0, 0, 0, 0, 0, 0, 0, 900, -900, 900, 0, 0))
    }
    // centi-amps
    const current = Math.round(data.current[i] * 100)
    parts.push(tlogPacket(processor, timeUs, 'sys_status', 0, 0, 0, 0, 16000, current, 50, 0, 0, 0, 0, 0, 0))
    if (i % 2 === 0) {
      const [lat, lon] = [LAT * 1e7, LON * 1e7].map(Math.round)
      parts.push(tlogPacket(processor, timeUs, 'gps_raw_int', 0, 3, lat, lon, 0, 80, 100, 0, 0, 12, 0, 0, 0, 0, 0, 0))
    }
  })
  return Buffer.concat(parts).buffer
}

describe('telemetry log', () => {
  const buffer = tlog()

  test('is summarized and fitted using the PARAM_VALUE calibration', async () => {
    const summary = await summarizeLog(bufferReader(buffer), 'flight.tlog') as LogSummary
    expect(summary.magfit.error).toBe(null)
    expect(logScore(summary).compass).toBe('RAW_IMU')
    const log = await extractFitLog(bufferReader(buffer), 'tlog') as FitLog
    expect(log.compasses.map((compass) => [compass.name, compass.instance])).toEqual([['RAW_IMU', 1]])
    expect(log.compasses[0].offsets).toBe(null)
    expect(log.params.length).toBe(Object.keys(OLD_PARAMS).length)
    expect(log.battery?.name).toBe('SYS_STATUS.current_battery')
    const result = computeFit('/logs/flight.tlog', log, summary.location!, {
      fitType: 'iron', fitMotor: true, yawSource: 'mag',
    })
    const [compass] = result.compasses
    expect(compass.fit.ok).toBe(true)
    if (compass.fit.ok) {
      expectCloseTo(compass.fit.cal.offsets, TRUE_CAL.offsets, 3)
      expectCloseTo(compass.fit.cal.motor, TRUE_CAL.motor, 0.2)
      expect(compass.after).toBeLessThan(2)
    }
  })

  test('only the messages of the first autopilot that sent a heartbeat', async () => {
    const log = await extractFitLog(bufferReader(tlog(true)), 'tlog') as FitLog
    expect(log.compasses[0].time.length).toBe(1500)
    expect(log.compasses[0].field.x).not.toContain(900)
    expect(log.attitude?.time.length).toBe(1500)
    expect(log.params.length).toBe(Object.keys(OLD_PARAMS).length)
  })
})

describe('battery samples', () => {
  test('are decimated like the other series', async () => {
    const writer = writerWith(FORMATS)
    for (let i = 0; i < 200; i += 1) {
      // 200 Hz
      writer.write('BAT', { TimeUS: 1e6 + i * 5000, Inst: 0, Curr: 10 + i })
    }
    const log = await extractFitLog(bufferReader(writer.toArrayBuffer()), 'dataflash') as FitLog
    const { time } = log.battery!
    expect(time.length).toBe(50)
    time.slice(1).forEach((t, i) => expect(t - time[i]).toBeGreaterThanOrEqual(20))
  })
})

describe('motor outputs and arming', () => {
  test('dataflash RCOU is decimated to 100 ms and keeps only the outputs that were ever non-zero', async () => {
    const writer = writerWith(FORMATS)
    for (let i = 0; i < 100; i += 1) {
      // 50 Hz, C3 starts at sample 40, C2 is always 0
      writer.write('RCOU', {
        TimeUS: 1e6 + i * 20000, C1: 1500 + i, C2: 0, C3: i >= 40 ? 1600 : 0,
      })
    }
    writer.write('ARM', { TimeUS: 1.2e6, ArmState: 1 })
    writer.write('ARM', { TimeUS: 1.3e6, ArmState: 1 })
    writer.write('ARM', { TimeUS: 2.5e6, ArmState: 0 })
    const log = await extractFitLog(bufferReader(writer.toArrayBuffer()), 'dataflash') as FitLog
    const outputs = log.outputs!
    expect(outputs.name).toBe('RCOU')
    expect(outputs.time.length).toBe(20)
    outputs.time.slice(1).forEach((t, i) => expect(t - outputs.time[i]).toBeGreaterThanOrEqual(100))
    expect(Object.keys(outputs.channels)).toEqual(['1', '3'])
    expect(outputs.channels[1].slice(0, 3)).toEqual([1500, 1505, 1510])
    expect(outputs.channels[3].length).toBe(20)
    expect(outputs.channels[3].slice(6, 10)).toEqual([0, 0, 1600, 1600])
    // changes only
    expect(log.arming).toEqual({ time: [1200, 2500], armed: [true, false] })
  })

  test('none without RCOU or ARM', async () => {
    const writer = writerWith(FORMATS)
    writer.write('BAT', { TimeUS: 1e6, Inst: 0, Curr: 10 })
    const log = await extractFitLog(bufferReader(writer.toArrayBuffer()), 'dataflash') as FitLog
    expect(log.outputs).toBe(null)
    expect(log.arming).toBe(null)
  })

  test('tlog SERVO_OUTPUT_RAW and HEARTBEAT arming of the autopilot', async () => {
    const processor = new MAVLink20Processor(null, 1, 1)
    const other = new MAVLink20Processor(null, 2, 1)
    const start = 1700000000e6
    const parts: Uint8Array[] = []
    function servos(first: number): number[] {
      return [first, 0, 1100, ...new Array(13).fill(0)]
    }
    const [type, autopilot] = [MAV_TYPE_SUBMARINE, MAV_AUTOPILOT_ARDUPILOTMEGA]
    for (let i = 0; i < 20; i += 1) {
      const timeUs = start + i * 50000
      // armed at the fourth heartbeat, disarmed at the eighth
      const baseMode = i >= 6 && i < 14 ? 128 : 0
      if (i % 2 === 0) {
        parts.push(tlogPacket(processor, timeUs, 'heartbeat', type, autopilot, baseMode, 0, 0, 3))
        parts.push(tlogPacket(other, timeUs, 'heartbeat', type, autopilot, 128, 0, 0, 3))
      }
      parts.push(tlogPacket(processor, timeUs, 'servo_output_raw', 0, 0, ...servos(1500 + i)))
      // outputs 17 to 32 of the same autopilot, and another vehicle
      parts.push(tlogPacket(processor, timeUs, 'servo_output_raw', 0, 1, ...servos(1900)))
      parts.push(tlogPacket(other, timeUs + 1000, 'servo_output_raw', 0, 0, ...servos(1000)))
    }
    const log = await extractFitLog(bufferReader(Buffer.concat(parts).buffer), 'tlog') as FitLog
    const outputs = log.outputs!
    expect(outputs.name).toBe('SERVO_OUTPUT_RAW')
    expect(outputs.time.length).toBe(10)
    expect(Object.keys(outputs.channels)).toEqual(['1', '3'])
    expect(outputs.channels[1]).toEqual([1500, 1502, 1504, 1506, 1508, 1510, 1512, 1514, 1516, 1518])
    expect(log.arming?.armed).toEqual([false, true, false])
    expect(log.arming?.time).toEqual([start, start + 300000, start + 700000].map((t) => t / 1000))
  })
})

describe('httpRangeReader', () => {
  const data = new Uint8Array(1000).map((_, i) => i % 256)

  function server(status = 206): { requests: string[], fetchImpl: typeof fetch } {
    const requests: string[] = []
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const range = (init.headers as Record<string, string>).Range
      requests.push(range)
      const [start, end] = range.replace('bytes=', '').split('-').map(Number)
      return new Response(data.slice(start, end + 1), { status })
    }) as unknown as typeof fetch
    return { requests, fetchImpl }
  }

  test('reads ranges with an inclusive end', async () => {
    const { requests, fetchImpl } = server()
    const reader = httpRangeReader('http://x/raw/log.bin', 1000, undefined, fetchImpl)
    const bytes = new Uint8Array(await reader.read(10, 20))
    expect(requests).toEqual(['bytes=10-19'])
    expect([...bytes]).toEqual([...data.slice(10, 20)])
    expect(reader.size).toBe(1000)
  })

  test('summarizes a log over HTTP the same as from memory', async () => {
    const log = dataflashLog()
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const [start, end] = (init.headers as Record<string, string>).Range.replace('bytes=', '').split('-').map(Number)
      return new Response(log.slice(start, end + 1), { status: 206 })
    }) as unknown as typeof fetch
    const reader = httpRangeReader('http://x/raw/log.bin', log.byteLength, undefined, fetchImpl)
    const remote = await summarizeLog(reader, 'log.bin', { chunkSize: 100000 })
    expect(remote).toEqual(await summarizeLog(bufferReader(log), 'log.bin'))
  })

  test('fails if the server ignores the range', async () => {
    const { fetchImpl } = server(200)
    const reader = httpRangeReader('http://x/raw/log.bin', 1000, undefined, fetchImpl)
    await expect(reader.read(0, 10)).rejects.toThrow('HTTP 200')
  })

  // A server that never answers, the request only ends when aborted
  const stalled = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
  })) as unknown as typeof fetch

  async function expectTimeout(): Promise<void> {
    const reader = httpRangeReader('http://x/raw/log.bin', 1000, new AbortController().signal, stalled, 20)
    await expect(reader.read(0, 10)).rejects.toThrow('Range request timed out')
    const controller = new AbortController()
    const cancelled = httpRangeReader('http://x/raw/log.bin', 1000, controller.signal, stalled, 10000).read(0, 10)
    controller.abort()
    await expect(cancelled).rejects.toThrow('Aborted')
  }

  test('a stalled request times out, a cancelled one is not a timeout', async () => {
    await expectTimeout()
  })

  test('the timeout grows with the range size', () => {
    const mib = 1024 * 1024
    expect(rangeTimeout(4 * mib)).toBe(60_000)
    expect(rangeTimeout(mib)).toBe(RANGE_TIMEOUT_MS)
    expect(rangeTimeout(10)).toBe(RANGE_TIMEOUT_MS)
    expect(rangeTimeout(8 * mib)).toBe(8 * RANGE_TIMEOUT_MS_PER_MIB)
    expect(rangeTimeout(10, 20)).toBe(20)
  })

  test('a larger range gets a larger timeout', async () => {
    // answers after 40 ms: a 10 byte range times out at 20 ms, 8 KiB gets 8192 / 1 MiB * 15 s = 118 ms
    const slow = (async (_url: string, init: RequestInit) => {
      await new Promise((resolve) => { setTimeout(resolve, 40) })
      if (init.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      const [start, end] = (init.headers as Record<string, string>).Range.replace('bytes=', '').split('-').map(Number)
      return new Response(new Uint8Array(end + 1 - start), { status: 206 })
    }) as unknown as typeof fetch
    const reader = httpRangeReader('http://x/raw/log.bin', 16384, undefined, slow, 20)
    await expect(reader.read(0, 10)).rejects.toThrow('Range request timed out')
    expect((await reader.read(0, 8192)).byteLength).toBe(8192)
  })

  test('also without AbortSignal.any', async () => {
    const signals = AbortSignal as unknown as { any?: unknown }
    const { any } = signals
    signals.any = undefined
    try {
      await expectTimeout()
    } finally {
      signals.any = any
    }
  })
})
