// Types of magfit.js exports that magfit.d.ts doesn't have, kept out of the vendored types
import type {
  Field, FitType, Vector, YawSource,
} from './vendor/tools/magfit'

export interface FitSelection {
  numValid: number
  indices: number[]
  weights: number[]
  coverage: number
  excitation: number
  expected: Field
  currentRange: number
}

declare module './vendor/tools/magfit' {
  export function selectFitSamples(input: {
    raw: Field
    roll: number[]
    pitch: number[]
    yaw: number[] | null
    current?: number[] | null
    earthField: Vector
    fitMotor?: boolean
    yawSource?: YawSource
    maxSamples?: number
  }): FitSelection
  export function fitBlocker(selection: FitSelection, fitType: FitType, fitMotor: boolean): string | null
}
