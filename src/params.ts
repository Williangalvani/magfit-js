import type { Calibration } from './types'

export const AXES = ['X', 'Y', 'Z'] as const

// Rows of a compass calibration, in param file order, keyed by param suffix
export const CALIBRATION_ROWS: { key: string, value: (cal: Calibration) => number }[] = [
  ...AXES.map((axis, i) => ({ key: `OFS_${axis}`, value: (cal: Calibration) => cal.offsets[i] })),
  ...AXES.map((axis, i) => ({ key: `DIA_${axis}`, value: (cal: Calibration) => cal.diagonals[i] })),
  ...AXES.map((axis, i) => ({ key: `ODI_${axis}`, value: (cal: Calibration) => cal.offDiagonals[i] })),
  { key: 'SCALE', value: (cal: Calibration) => cal.scale },
  ...AXES.map((axis, i) => ({ key: `MOT_${axis}`, value: (cal: Calibration) => cal.motor[i] })),
]

export const MAX_COMPASSES = 3

// Firmwares that have COMPASS1_OFS_X instead of COMPASS_OFS_X
export function isNewParamFormat(params: Record<string, number | undefined>): boolean {
  return params.COMPASS_OFS_X === undefined && params.COMPASS1_OFS_X !== undefined
}

// COMPASS_OFS (compass 1), COMPASS_OFS2, or COMPASS2_OFS in the new format
export function compassParamName(name: string, compass: number, newFormat = false): string {
  if (newFormat) {
    return `COMPASS${compass}_${name}`
  }
  return compass === 1 ? `COMPASS_${name}` : `COMPASS_${name}${compass}`
}

// Full param name of a CALIBRATION_ROWS key (OFS_X, SCALE...)
export function calibrationParamName(key: string, compass: number, newFormat = false): string {
  const [base, axis] = key.split('_')
  const name = compassParamName(base, compass, newFormat)
  return axis === undefined ? name : `${name}_${axis}`
}

export function externalParamName(compass: number, newFormat = false): string {
  return newFormat || compass === 1 ? compassParamName('EXTERNAL', compass, newFormat) : `COMPASS_EXTERN${compass}`
}

export function devIdParamName(compass: number, newFormat = false): string {
  return compassParamName('DEV_ID', compass, newFormat)
}

export function orientParamName(compass: number, newFormat = false): string {
  return compassParamName('ORIENT', compass, newFormat)
}

// Calibration params of a compass, missing ones take the firmware defaults
export function calibrationFromParams(params: Record<string, number | undefined>, compass: number): Calibration {
  const newFormat = isNewParamFormat(params)
  function get(name: string, fallback: number): number {
    const value = params[name]
    return value !== undefined && Number.isFinite(value) ? value : fallback
  }
  function vector(name: string, fallback: number): [number, number, number] {
    return AXES.map(
      (axis) => get(`${compassParamName(name, compass, newFormat)}_${axis}`, fallback),
    ) as [number, number, number]
  }
  return {
    offsets: vector('OFS', 0),
    diagonals: vector('DIA', 1),
    offDiagonals: vector('ODI', 0),
    scale: get(compassParamName('SCALE', compass, newFormat), 0),
    motor: vector('MOT', 0),
  }
}
