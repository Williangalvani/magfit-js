// The motor output and arming state of a log, to check that the battery current follows the motors. As UAVLogViewer's
// MagFitTool (extractThrottle() and armedAt()).
import type { FitArming, FitOutputs } from './types'

// RCOU logs up to 32 outputs, SERVO_OUTPUT_RAW has 16
export const MAX_OUTPUTS = 32

function range(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i)
}

// SERVOn_FUNCTION values of outputs driving a motor: throttle, throttle left/right, motors 1 to 32
const THROTTLE_SERVO_FUNCTION = 70
const THROTTLE_LR_SERVO_FUNCTIONS = new Set([73, 74])
const MOTOR_SERVO_FUNCTIONS = new Set([
  THROTTLE_SERVO_FUNCTION, ...THROTTLE_LR_SERVO_FUNCTIONS, ...range(33, 40), ...range(82, 85), ...range(160, 179),
])

// SERVOn_MIN, MAX and TRIM defaults
const DEFAULT_MIN = 1100
const DEFAULT_MAX = 1900
const DEFAULT_TRIM = 1500

export interface ThrottleSeries {
  name: FitOutputs['name']
  time: number[]
  // 0 to 1
  throttle: number[]
}

interface MotorChannel {
  values: number[] | null
  reversible: boolean
  min: number
  max: number
  trim: number
}

function servoParam(params: Record<string, number>, n: number, name: string, fallback: number): number {
  const value = params[`SERVO${n}_${name}`]
  return Number.isFinite(value) ? value : fallback
}

function level({
  min, max, trim, reversible,
}: MotorChannel, pwm: number): number {
  if (!(pwm > 0)) {
    return 0
  }
  let value: number
  if (!reversible) {
    value = (pwm - min) / (max - min)
  } else {
    value = pwm >= trim ? (pwm - trim) / (max - trim) : (trim - pwm) / (trim - min)
  }
  return Math.min(1, Math.max(0, value))
}

// The highest output (0 to 1) of the outputs driving a motor at each output sample, null if no output drives a motor.
// params: the log's, at its end. A motor output that is not in outputs was always 0.
export function throttleSeries(outputs: FitOutputs | null, params: Record<string, number>): ThrottleSeries | null {
  if (outputs === null) {
    return null
  }
  // a Rover throttle (with CRUISE_SPEED) goes in reverse below its trim
  const reversibleThrottle = 'CRUISE_SPEED' in params
  const channels: MotorChannel[] = []
  for (let n = 1; n <= MAX_OUTPUTS; n += 1) {
    const servoFunction = params[`SERVO${n}_FUNCTION`]
    if (!MOTOR_SERVO_FUNCTIONS.has(servoFunction)) {
      continue
    }
    channels.push({
      values: outputs.channels[n] ?? null,
      reversible: THROTTLE_LR_SERVO_FUNCTIONS.has(servoFunction)
        || servoFunction === THROTTLE_SERVO_FUNCTION && reversibleThrottle,
      min: servoParam(params, n, 'MIN', DEFAULT_MIN),
      max: servoParam(params, n, 'MAX', DEFAULT_MAX),
      trim: servoParam(params, n, 'TRIM', DEFAULT_TRIM),
    })
  }
  if (channels.length === 0) {
    return null
  }
  return {
    name: outputs.name,
    time: outputs.time,
    throttle: outputs.time.map((_, i) => Math.max(
      ...channels.map((channel) => level(channel, channel.values?.[i] ?? 0)),
    )),
  }
}

// The armed state at each time (ascending), before the first change the opposite of it. null if unknown.
export function armedAt(arming: FitArming | null, time: number[]): boolean[] | null {
  if (arming === null || arming.time.length === 0) {
    return null
  }
  let j = -1
  return time.map((t) => {
    while (j + 1 < arming.time.length && arming.time[j + 1] <= t) {
      j += 1
    }
    return j < 0 ? !arming.armed[0] : arming.armed[j]
  })
}
