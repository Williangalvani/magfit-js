// Reads the data a MAGFit fit needs (compass, attitude, battery current and
// params) from a dataflash log or a tlog, in chunks, the same way the vendored
// summarizers (vendor/tools/parsers/dataflashSummary.js and tlogSummary.js)
// read logs. The summaries only keep coverage statistics, a fit needs the
// samples and the calibration that was applied to them.
import { Buffer } from 'buffer'

import { MAX_OUTPUTS } from './motorOutput'
import type {
  CompassSamples, FitArming, FitLog, FitOutputs, LogKind,
} from './types'
import { mavlink20, MAVLink20Processor, MavlinkMessage } from './vendor/libs/mavlink'
import DataflashParser, { DataflashFormat } from './vendor/tools/parsers/JsDataflashParser/parser'
import type { LogReader } from './vendor/tools/parsers/summarizeLog'

export interface ExtractOptions {
  chunkSize?: number
  onProgress?: (fraction: number) => void
  isCancelled?: () => boolean
}

const DEFAULT_CHUNK_SIZE = 4 << 20
// Same decimation as vendor/tools/logSummary.js, the fit uses at most a few
// thousand samples chosen by attitude
const MIN_SAMPLE_INTERVAL = 20
// The motor output is only compared with the battery current
const OUTPUT_SAMPLE_INTERVAL = 100
const DEG_TO_RAD = Math.PI / 180

type Vector = [number, number, number]

class FitLogBuilder {
  private compasses = new Map<string, CompassSamples>()

  private attitude = {
    time: [] as number[], roll: [] as number[], pitch: [] as number[], yaw: [] as number[],
  }

  private battery: FitLog['battery'] = null

  private outputs: FitOutputs | null = null

  private arming: FitArming = { time: [], armed: [] }

  private params: [number, string, number][] = []

  compassSample(
    name: string,
    instance: number,
    t: number,
    field: Vector,
    offsets: Vector | null = null,
    motor: Vector | null = null,
  ): void {
    if (!Number.isFinite(t) || field[0] === 0 && field[1] === 0 && field[2] === 0) {
      // not a reading, e.g. RAW_IMU on a vehicle without a compass
      return
    }
    let compass = this.compasses.get(name)
    if (compass === undefined) {
      compass = {
        name,
        instance,
        time: [],
        field: { x: [], y: [], z: [] },
        offsets: offsets ? { x: [], y: [], z: [] } : null,
        motor: motor ? { x: [], y: [], z: [] } : null,
      }
      this.compasses.set(name, compass)
    }
    const n = compass.time.length
    if (n > 0 && t - compass.time[n - 1] < MIN_SAMPLE_INTERVAL) {
      return
    }
    compass.time.push(t)
    push(compass.field, field)
    if (compass.offsets) {
      push(compass.offsets, offsets ?? [NaN, NaN, NaN])
    }
    if (compass.motor) {
      push(compass.motor, motor ?? [NaN, NaN, NaN])
    }
  }

  attitudeSample(t: number, roll: number, pitch: number, yaw: number): void {
    const att = this.attitude
    const n = att.time.length
    if (!Number.isFinite(t) || n > 0 && t - att.time[n - 1] < MIN_SAMPLE_INTERVAL) {
      return
    }
    att.time.push(t)
    att.roll.push(roll)
    att.pitch.push(pitch)
    att.yaw.push(yaw)
  }

  // Only the first battery, as MagFitTool uses for motor compensation
  batterySample(name: string, t: number, current: number): void {
    if (this.battery === null) {
      this.battery = { name, time: [], current: [] }
    }
    const { time } = this.battery
    const n = time.length
    if (this.battery.name !== name || !Number.isFinite(t) || n > 0 && t - time[n - 1] < MIN_SAMPLE_INTERVAL) {
      return
    }
    time.push(t)
    this.battery.current.push(current)
  }

  // values: [output number, PWM]. An output gets its series at its first non-zero value, it was 0 before.
  outputSample(name: FitOutputs['name'], t: number, values: [number, number][]): void {
    if (this.outputs === null) {
      this.outputs = { name, time: [], channels: {} }
    }
    const { time, channels } = this.outputs
    const n = time.length
    if (!Number.isFinite(t) || n > 0 && t - time[n - 1] < OUTPUT_SAMPLE_INTERVAL) {
      return
    }
    time.push(t)
    for (const [channel, value] of values) {
      if (channels[channel] === undefined && value !== 0) {
        channels[channel] = new Array(n).fill(0)
      }
      channels[channel]?.push(value)
    }
    for (const series of Object.values(channels)) {
      if (series.length === n) {
        series.push(0)
      }
    }
  }

  armedSample(t: number, armed: boolean): void {
    const { time, armed: states } = this.arming
    if (Number.isFinite(t) && (states.length === 0 || states[states.length - 1] !== armed)) {
      time.push(t)
      states.push(armed)
    }
  }

  param(t: number, name: string, value: number): void {
    if (name && Number.isFinite(value)) {
      this.params.push([t, name, value])
    }
  }

  finish(kind: LogKind): FitLog {
    const { battery, outputs, arming } = this
    return {
      kind,
      compasses: [...this.compasses.values()].sort((a, b) => a.instance - b.instance),
      attitude: this.attitude.time.length >= 2 ? this.attitude : null,
      // like MagFitTool, a battery that never measured a current has none
      battery: battery && battery.current.some((c) => Number.isFinite(c) && c !== 0) ? battery : null,
      outputs: outputs && outputs.time.length > 0 ? outputs : null,
      arming: arming.time.length > 0 ? arming : null,
      params: this.params,
    }
  }
}

function push(field: CompassSamples['field'], value: Vector): void {
  field.x.push(value[0])
  field.y.push(value[1])
  field.z.push(value[2])
}

// Dataflash

const HEAD1 = 0xA3
const HEAD2 = 0x95
const HEADER_SIZE = 3
const FMT_TYPE = 128
const MIN_DATAFLASH_CHUNK_SIZE = 512

type Values = Record<string, number | string>
type DataflashHandler = (builder: FitLogBuilder, name: string, values: Values, t: number) => void

const INSTANCE_COLUMNS = ['I', 'Inst', 'Instance']
function instanceOf(name: string, values: Values): number {
  for (const column of INSTANCE_COLUMNS) {
    if (values[column] !== undefined) {
      return values[column] as number
    }
  }
  const suffix = name.match(/(\d)$/)
  return suffix ? Number(suffix[1]) - 1 : 0
}

function vectorOf(values: Values, columns: string[]): Vector | null {
  return columns.every((column) => values[column] !== undefined)
    ? columns.map((column) => values[column] as number) as Vector
    : null
}

function dataflashCompass(builder: FitLogBuilder, name: string, values: Values, t: number): void {
  const instance = instanceOf(name, values)
  // the names MagFitTool uses for the compass messages
  const compassName = values.I !== undefined ? `${name}[${values.I}]` : name
  const field = vectorOf(values, ['MagX', 'MagY', 'MagZ'])
  if (field === null) {
    return
  }
  builder.compassSample(
    compassName,
    instance + 1,
    t,
    field,
    vectorOf(values, ['OfsX', 'OfsY', 'OfsZ']),
    vectorOf(values, ['MOX', 'MOY', 'MOZ']) ?? vectorOf(values, ['MOfsX', 'MOfsY', 'MOfsZ']),
  )
}

function dataflashBattery(builder: FitLogBuilder, name: string, values: Values, t: number): void {
  if (instanceOf(name, values) === 0) {
    builder.batterySample('BAT.Curr', t, values.Curr as number)
  }
}

const MAG_COLUMNS = ['MagX', 'MagY', 'MagZ', 'OfsX', 'OfsY', 'OfsZ', 'MOX', 'MOY', 'MOZ', 'MOfsX', 'MOfsY', 'MOfsZ']
const OUTPUT_NUMBERS = Array.from({ length: MAX_OUTPUTS }, (_, i) => i + 1)
const RCOU_COLUMNS = OUTPUT_NUMBERS.map((n) => `C${n}`)

function dataflashOutputs(builder: FitLogBuilder, name: string, values: Values, t: number): void {
  const outputs: [number, number][] = []
  for (const n of OUTPUT_NUMBERS) {
    const value = values[`C${n}`]
    if (value !== undefined) {
      outputs.push([n, value as number])
    }
  }
  builder.outputSample('RCOU', t, outputs)
}

const DATAFLASH_HANDLERS: Record<string, { columns: string[], handle: DataflashHandler }> = {
  ATT: {
    columns: ['Roll', 'Pitch', 'Yaw'],
    handle: (builder, name, values, t) => builder.attitudeSample(
      t,
      (values.Roll as number) * DEG_TO_RAD,
      (values.Pitch as number) * DEG_TO_RAD,
      (values.Yaw as number) * DEG_TO_RAD,
    ),
  },
  MAG: { columns: ['I', ...MAG_COLUMNS], handle: dataflashCompass },
  MAG2: { columns: MAG_COLUMNS, handle: dataflashCompass },
  MAG3: { columns: MAG_COLUMNS, handle: dataflashCompass },
  BAT: { columns: ['Inst', 'Instance', 'Curr'], handle: dataflashBattery },
  RCOU: { columns: RCOU_COLUMNS, handle: dataflashOutputs },
  ARM: {
    columns: ['ArmState'],
    handle: (builder, name, values, t) => {
      if (values.ArmState !== undefined) {
        builder.armedSample(t, Boolean(values.ArmState))
      }
    },
  },
  PARM: {
    columns: ['Name', 'Value'],
    handle: (builder, name, values, t) => builder.param(t, values.Name as string, values.Value as number),
  },
}

interface Format {
  name: string
  size: number
  fields: [string, number, string][] | null
  handle: DataflashHandler | null
}

function makeFormat(decoder: DataflashParser, fmt: DataflashFormat): Format | null {
  let size = 0
  const offsets: number[] = []
  for (const type of fmt.Format) {
    offsets.push(size)
    size += decoder.get_size_of(type) ?? NaN
  }
  if (!Number.isFinite(size)) {
    return null
  }
  const columns = (fmt.Columns as string).split(',')
  const handler = DATAFLASH_HANDLERS[fmt.Name]
  let fields: Format['fields'] = null
  if (handler) {
    fields = []
    for (const column of ['TimeUS', 'TimeMS', ...handler.columns]) {
      const index = columns.indexOf(column)
      if (index !== -1) {
        fields.push([column, offsets[index], fmt.Format.charAt(index)])
      }
    }
  }
  return {
    name: fmt.Name, size, fields, handle: handler ? handler.handle : null,
  }
}

function timeOf(values: Values): number {
  return values.TimeUS !== undefined ? (values.TimeUS as number) / 1000 : values.TimeMS as number
}

async function extractDataflash(reader: LogReader, options: ExtractOptions): Promise<FitLog | null> {
  const decoder = new DataflashParser(false)
  const fmt = decoder.FMT[FMT_TYPE]
  const fmtFormat = makeFormat(decoder, {
    Name: 'FMT', Format: fmt.Format, Columns: (fmt.Columns as string[]).join(','),
  }) as Format
  const formats: Format[] = []
  const builder = new FitLogBuilder()
  const readSize = Math.max(options.chunkSize ?? DEFAULT_CHUNK_SIZE, MIN_DATAFLASH_CHUNK_SIZE)
  let position = 0
  while (position < reader.size) {
    if (options.isCancelled?.()) {
      return null
    }
    const end = Math.min(reader.size, position + readSize)
    const buffer = await reader.read(position, end)
    const bytes = new Uint8Array(buffer)
    decoder.buffer = buffer
    decoder.data = new DataView(buffer)
    let offset = 0
    while (offset + HEADER_SIZE <= bytes.length) {
      if (bytes[offset] !== HEAD1 || bytes[offset + 1] !== HEAD2) {
        offset += 1
        continue
      }
      const type = bytes[offset + 2]
      const format = type === FMT_TYPE ? fmtFormat : formats[type]
      if (format === undefined) {
        offset += HEADER_SIZE
        continue
      }
      const body = offset + HEADER_SIZE
      if (body + format.size > bytes.length) {
        // incomplete, read it again with the next chunk
        break
      }
      decoder.offset = body
      if (type === FMT_TYPE) {
        const struct = decoder.FORMAT_TO_STRUCT(fmt)
        const newFormat = makeFormat(decoder, struct as unknown as DataflashFormat)
        if (newFormat !== null) {
          formats[struct.Type as number] = newFormat
        }
      } else if (format.fields !== null && format.handle !== null) {
        const values: Values = {}
        for (const [column, fieldOffset, fieldType] of format.fields) {
          decoder.offset = body + fieldOffset
          values[column] = decoder.parse_type(fieldType) as number | string
        }
        format.handle(builder, format.name, values, timeOf(values))
      }
      offset = body + format.size
    }
    if (end === reader.size) {
      break
    }
    position += Math.max(offset, 1)
    options.onProgress?.(position / reader.size)
  }
  options.onProgress?.(1)
  return builder.finish('dataflash')
}

// Telemetry logs: 8 byte big endian unix time in us before each MAVLink packet

const TIMESTAMP_SIZE = 8
const MIN_TLOG_CHUNK_SIZE = 1024
const MAGIC_V1 = 254
const MAGIC_V2 = 253
const V1_OVERHEAD = 8
const V2_OVERHEAD = 12
const V2_SIGNATURE_SIZE = 13
const MIN_TIME_US = 946684800e6
const MAX_TIME_US = 4102444800e6
const MAV_COMP_ID_AUTOPILOT1 = 1
const MAV_AUTOPILOT_INVALID = 8
const MAV_MODE_FLAG_SAFETY_ARMED = 128

type TlogHandler = (builder: FitLogBuilder, message: MavlinkMessage, t: number) => void

function tlogCompass(name: string, instance: number): TlogHandler {
  return (builder, m, t) => builder.compassSample(
    name,
    instance,
    t,
    [m.xmag as number, m.ymag as number, m.zmag as number],
  )
}

const TLOG_HANDLERS: Record<string, TlogHandler> = {
  ATTITUDE: (builder, m, t) => builder.attitudeSample(t, m.roll as number, m.pitch as number, m.yaw as number),
  RAW_IMU: tlogCompass('RAW_IMU', 1),
  SCALED_IMU2: tlogCompass('SCALED_IMU2', 2),
  SCALED_IMU3: tlogCompass('SCALED_IMU3', 3),
  SYS_STATUS: (builder, m, t) => {
    // centi-amps, -1 if not measured
    const current = m.current_battery as number
    builder.batterySample('SYS_STATUS.current_battery', t, current < 0 ? NaN : current / 100)
  },
  PARAM_VALUE: (builder, m, t) => {
    builder.param(t, String(m.param_id).replace(/\0.*$/, ''), m.param_value as number)
  },
  SERVO_OUTPUT_RAW: (builder, m, t) => {
    // other ports have other outputs in the same fields
    if (m.port !== 0) {
      return
    }
    const outputs: [number, number][] = []
    for (const n of OUTPUT_NUMBERS) {
      const value = m[`servo${n}_raw`]
      if (typeof value === 'number') {
        outputs.push([n, value])
      }
    }
    builder.outputSample('SERVO_OUTPUT_RAW', t, outputs)
  },
}

let tlogHandlersById: Record<number, TlogHandler> | null = null
function tlogHandlers(): Record<number, TlogHandler> {
  if (tlogHandlersById === null) {
    tlogHandlersById = {}
    for (const [name, handler] of Object.entries(TLOG_HANDLERS)) {
      tlogHandlersById[mavlink20.nameMap[name]] = handler
    }
  }
  return tlogHandlersById
}

function packetAt(bytes: Uint8Array, offset: number): { length: number, signature: number, id: number } | null {
  const magic = bytes[offset]
  if (magic === MAGIC_V1) {
    return { length: bytes[offset + 1] + V1_OVERHEAD, signature: 0, id: bytes[offset + 5] }
  }
  if (magic === MAGIC_V2) {
    return {
      length: bytes[offset + 1] + V2_OVERHEAD,
      signature: (bytes[offset + 2] & 1) !== 0 ? V2_SIGNATURE_SIZE : 0,
      id: bytes[offset + 7] | bytes[offset + 8] << 8 | bytes[offset + 9] << 16,
    }
  }
  return null
}

async function extractTlog(reader: LogReader, options: ExtractOptions): Promise<FitLog | null> {
  const processor = new MAVLink20Processor()
  const handlers = tlogHandlers()
  const heartbeatId = mavlink20.nameMap.HEARTBEAT
  const builder = new FitLogBuilder()
  // Of the first autopilot heartbeat, a tlog may have more vehicles. Until then the system is unknown and every
  // autopilot's messages are used.
  let system: number | null = null
  const readSize = Math.max(options.chunkSize ?? DEFAULT_CHUNK_SIZE, MIN_TLOG_CHUNK_SIZE)
  let position = 0
  while (position < reader.size) {
    if (options.isCancelled?.()) {
      return null
    }
    const end = Math.min(reader.size, position + readSize)
    const buffer = await reader.read(position, end)
    const bytes = new Uint8Array(buffer)
    const data = new DataView(buffer)
    let offset = 0
    while (offset + TIMESTAMP_SIZE + V1_OVERHEAD <= bytes.length) {
      const timeUs = data.getUint32(offset) * 4294967296 + data.getUint32(offset + 4)
      const packet = timeUs >= MIN_TIME_US && timeUs <= MAX_TIME_US
        ? packetAt(bytes, offset + TIMESTAMP_SIZE)
        : null
      if (packet === null) {
        offset += 1
        continue
      }
      const packetEnd = offset + TIMESTAMP_SIZE + packet.length + packet.signature
      if (packetEnd > bytes.length) {
        break
      }
      const handler = handlers[packet.id]
      const heartbeat = packet.id === heartbeatId
      if (handler !== undefined || heartbeat) {
        let message: MavlinkMessage
        try {
          message = processor.decode(Buffer.from(buffer, offset + TIMESTAMP_SIZE, packet.length))
        } catch (_error) {
          // not a packet (or a corrupt one), look for the next
          offset += 1
          continue
        }
        const { srcComponent, srcSystem } = message.header
        const autopilot = srcComponent === MAV_COMP_ID_AUTOPILOT1
        if (autopilot && heartbeat && message.autopilot !== MAV_AUTOPILOT_INVALID) {
          system = system ?? srcSystem
          if (srcSystem === system) {
            builder.armedSample(timeUs / 1000, ((message.base_mode as number) & MAV_MODE_FLAG_SAFETY_ARMED) !== 0)
          }
        } else if (autopilot && handler !== undefined && (system === null || srcSystem === system)) {
          handler(builder, message, timeUs / 1000)
        }
      }
      offset = packetEnd
    }
    if (end === reader.size) {
      break
    }
    position += Math.max(offset, 1)
    options.onProgress?.(position / reader.size)
  }
  options.onProgress?.(1)
  return builder.finish('tlog')
}

// null if cancelled
export default function extractFitLog(reader: LogReader, kind: LogKind, options: ExtractOptions = {}):
  Promise<FitLog | null> {
  return kind === 'tlog' ? extractTlog(reader, options) : extractDataflash(reader, options)
}
