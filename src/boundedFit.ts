// Iron fit with every param inside the vendored PARAM_RANGES, for logs whose unconstrained iron fit
// (fitCalibration) comes out of range. Same samples, bin weights and cost as fitCalibration, with SCALE
// fixed to 1, minimised by projected Levenberg-Marquardt: a param at a bound whose gradient points out of
// the box is held for the step, steps are clipped to the box and only taken if the cost decreases.
import type {
  Calibration, Field, FitFailure, FitSuccess, Vector, YawSource,
} from './vendor/tools/magfit'
import {
  applyCalibration, calibrationError, fitBlocker, PARAM_RANGES, rangeViolations, rangeWarnings, selectFitSamples,
} from './vendor/tools/magfit'
import type { FitSelection } from './vendorTypes'

export interface BoundedFitInput {
  raw: Field
  roll: number[]
  pitch: number[]
  yaw: number[] | null
  current?: number[] | null
  earthField: Vector
  fitMotor?: boolean
  yawSource?: YawSource
  maxSamples?: number
  // Starting points besides identity, e.g. the unconstrained fit
  starts?: Calibration[]
}

export interface BoundedFitSuccess extends FitSuccess {
  // Params (as in rangeViolations, e.g. DIA_Z) that ended on a bound
  atBounds: string[]
}

export type BoundedFitOutcome = FitFailure | BoundedFitSuccess

// rangeViolations() uses open ranges, the bounds are this fraction of each range inside them
export const BOUND_MARGIN = 1e-3
const MAX_ITERATIONS = 100
const TOLERANCE = 1e-10
const MAX_DAMPING = 1e12

const AXES = ['X', 'Y', 'Z']
const GROUPS = [['OFS', PARAM_RANGES.offsets], ['DIA', PARAM_RANGES.diagonals], ['ODI', PARAM_RANGES.offDiagonals],
  ['MOT', PARAM_RANGES.motor]] as const
const PARAM_NAMES = GROUPS.flatMap(([prefix]) => AXES.map((axis) => `${prefix}_${axis}`))
const LOWER = GROUPS.flatMap(([, [low, high]]) => AXES.map(() => low + BOUND_MARGIN * (high - low)))
const UPPER = GROUPS.flatMap(([, [low, high]]) => AXES.map(() => high - BOUND_MARGIN * (high - low)))

function clamp(p: number[]): number[] {
  return p.map((value, i) => Math.min(UPPER[i], Math.max(LOWER[i], value)))
}

// SCALE folded into the iron matrix, as the fit keeps it at 1
function paramsOf(cal: Calibration): number[] {
  const scale = Number.isFinite(cal.scale) && cal.scale !== 0 ? cal.scale : 1
  return [
    ...cal.offsets, ...cal.diagonals.map((v) => v * scale), ...cal.offDiagonals.map((v) => v * scale), ...cal.motor,
  ]
}

function calibrationOf(p: number[], fitMotor: boolean): Calibration {
  return {
    offsets: p.slice(0, 3) as Vector,
    diagonals: p.slice(3, 6) as Vector,
    offDiagonals: p.slice(6, 9) as Vector,
    scale: 1,
    motor: fitMotor ? p.slice(9, 12) as Vector : [0, 0, 0],
  }
}

// Solves (A + damping * diag(A)) x = -g on the free params by Cholesky, null if not positive definite
function dampedStep(A: Float64Array, g: Float64Array, size: number, free: number[], damping: number): number[] | null {
  const m = free.length
  let maxDiagonal = 0
  free.forEach((i) => { maxDiagonal = Math.max(maxDiagonal, A[i * size + i]) })
  const L = new Float64Array(m * m)
  for (let r = 0; r < m; r += 1) {
    for (let c = 0; c <= r; c += 1) {
      let sum = A[free[r] * size + free[c]]
      if (r === c) {
        sum += damping * Math.max(A[free[r] * size + free[r]], 1e-12 * maxDiagonal)
      }
      for (let k = 0; k < c; k += 1) {
        sum -= L[r * m + k] * L[c * m + k]
      }
      if (r === c) {
        if (!(sum > 0)) {
          return null
        }
        L[r * m + r] = Math.sqrt(sum)
      } else {
        L[r * m + c] = sum / L[c * m + c]
      }
    }
  }
  const y = new Array(m).fill(0)
  for (let r = 0; r < m; r += 1) {
    let sum = -g[free[r]]
    for (let k = 0; k < r; k += 1) {
      sum -= L[r * m + k] * y[k]
    }
    y[r] = sum / L[r * m + r]
  }
  for (let r = m - 1; r >= 0; r -= 1) {
    let sum = y[r]
    for (let k = r + 1; k < m; k += 1) {
      sum -= L[k * m + r] * y[k]
    }
    y[r] = sum / L[r * m + r]
  }
  return y.every(Number.isFinite) ? y : null
}

interface Linearization {
  cost: number
  // Normal matrix J'WJ (size x size) and gradient J'Wr of the weighted residuals
  A: Float64Array
  g: Float64Array
}

// Adds a residual of weight w along the unit vector u of a sample's corrected field m (r + o) + motor * amps,
// where v = r + o. Only the upper triangle of A is filled.
function addResidual(
  state: Linearization & { row: Float64Array, size: number },
  m: number[][],
  w: number,
  residual: number,
  u: number[],
  v: number[],
  amps: number,
): void {
  const {
    A, g, row, size,
  } = state
  state.cost += w * residual * residual
  for (let k = 0; k < 3; k += 1) {
    row[k] = m[0][k] * u[0] + m[1][k] * u[1] + m[2][k] * u[2]
    row[3 + k] = u[k] * v[k]
  }
  row[6] = u[0] * v[1] + u[1] * v[0]
  row[7] = u[0] * v[2] + u[2] * v[0]
  row[8] = u[1] * v[2] + u[2] * v[1]
  if (size === 12) {
    row[9] = u[0] * amps
    row[10] = u[1] * amps
    row[11] = u[2] * amps
  }
  for (let a = 0; a < size; a += 1) {
    const wa = w * row[a]
    g[a] += wa * residual
    for (let b = a; b < size; b += 1) {
      A[a * size + b] += wa * row[b]
    }
  }
}

// The selected samples and the cost. For yawSource 'mag' the expected field has the heading of the corrected
// one, so the error vector has no component along the horizontal tangent: per sample the residuals are the
// horizontal magnitude and the down component of the corrected field minus those of the earth field. For
// 'att' they are the three components of corrected minus expected.
class Problem {
  readonly size: number

  private readonly n: number

  private readonly raw: Float64Array

  private readonly current: Float64Array

  private readonly weights: Float64Array

  // body frame down axis for 'mag', expected field for 'att'
  private readonly axes: Float64Array

  private readonly horizontal: number

  private readonly vertical: number

  constructor(
    raw: Field,
    selection: FitSelection,
    roll: number[],
    pitch: number[],
    current: number[] | null,
    earthField: Vector,
    private readonly useMagYaw: boolean,
    fitMotor: boolean,
  ) {
    const { indices } = selection
    this.size = fitMotor ? 12 : 9
    this.n = indices.length
    this.raw = new Float64Array(3 * this.n)
    this.current = new Float64Array(this.n)
    this.weights = Float64Array.from(selection.weights)
    this.axes = new Float64Array(3 * this.n)
    const [north, east, down] = earthField
    this.horizontal = Math.hypot(north, east)
    this.vertical = down
    indices.forEach((i, j) => {
      this.raw.set([raw.x[i], raw.y[i], raw.z[i]], 3 * j)
      this.current[j] = fitMotor && current ? current[i] : 0
      if (useMagYaw) {
        const cp = Math.cos(pitch[i])
        this.axes.set([-Math.sin(pitch[i]), Math.sin(roll[i]) * cp, Math.cos(roll[i]) * cp], 3 * j)
      } else {
        const { expected } = selection
        this.axes.set([expected.x[j], expected.y[j], expected.z[j]], 3 * j)
      }
    })
  }

  linearize(p: number[]): Linearization {
    const { size } = this
    const state = {
      cost: 0, A: new Float64Array(size * size), g: new Float64Array(size), row: new Float64Array(size), size,
    }
    const m = [[p[3], p[6], p[7]], [p[6], p[4], p[8]], [p[7], p[8], p[5]]]
    const motor = size === 12 ? [p[9], p[10], p[11]] : [0, 0, 0]

    for (let j = 0; j < this.n; j += 1) {
      const w = this.weights[j]
      if (!(w > 0)) {
        continue
      }
      const amps = this.current[j]
      const v = [0, 1, 2].map((k) => this.raw[3 * j + k] + p[k])
      const c = [0, 1, 2].map((k) => m[k][0] * v[0] + m[k][1] * v[1] + m[k][2] * v[2] + motor[k] * amps)
      const a = [this.axes[3 * j], this.axes[3 * j + 1], this.axes[3 * j + 2]]
      if (this.useMagYaw) {
        const down = c[0] * a[0] + c[1] * a[1] + c[2] * a[2]
        const h = [c[0] - down * a[0], c[1] - down * a[1], c[2] - down * a[2]]
        const length = Math.hypot(h[0], h[1], h[2])
        const u = length > 0 ? h.map((value) => value / length) : [0, 0, 0]
        addResidual(state, m, w, length - this.horizontal, u, v, amps)
        addResidual(state, m, w, down - this.vertical, a, v, amps)
      } else {
        addResidual(state, m, w, c[0] - a[0], [1, 0, 0], v, amps)
        addResidual(state, m, w, c[1] - a[1], [0, 1, 0], v, amps)
        addResidual(state, m, w, c[2] - a[2], [0, 0, 1], v, amps)
      }
    }
    const { cost, A, g } = state
    for (let a = 0; a < size; a += 1) {
      for (let b = 0; b < a; b += 1) {
        A[a * size + b] = A[b * size + a]
      }
    }
    return { cost, A, g }
  }

  minimize(start: number[]): { p: number[], cost: number, iterations: number, converged: boolean } {
    const { size } = this
    let p = clamp(start).slice(0, size)
    let state = this.linearize(p)
    let damping = 1e-3
    let iterations = 0
    let converged = false
    while (iterations < MAX_ITERATIONS) {
      iterations += 1
      const { g } = state
      const point = p
      const free = point.map((_, i) => i)
        .filter((i) => !(point[i] <= LOWER[i] && g[i] > 0) && !(point[i] >= UPPER[i] && g[i] < 0))
      if (free.length === 0) {
        converged = true
        break
      }
      const step = dampedStep(state.A, g, size, free, damping)
      if (step === null) {
        damping *= 10
        if (damping > MAX_DAMPING) {
          break
        }
        continue
      }
      const next = [...point]
      free.forEach((i, k) => { next[i] = point[i] + step[k] })
      const trial = clamp(next).slice(0, size)
      if (trial.every((value, i) => Math.abs(value - point[i]) <= 1e-12 * (UPPER[i] - LOWER[i]))) {
        converged = true
        break
      }
      const trialState = this.linearize(trial)
      if (trialState.cost < state.cost) {
        const improvement = (state.cost - trialState.cost) / Math.max(state.cost, Number.MIN_VALUE)
        p = trial
        state = trialState
        damping = Math.max(damping / 3, 1e-9)
        if (improvement < TOLERANCE && damping < 1) {
          converged = true
          break
        }
      } else {
        damping *= 4
        if (damping > MAX_DAMPING) {
          // no step decreases the cost
          converged = true
          break
        }
      }
    }
    return {
      p, cost: state.cost, iterations, converged,
    }
  }
}

function failure(message: string): FitFailure {
  return { ok: false, message }
}

function pick(values: number[], indices: number[]): number[] {
  return indices.map((i) => values[i])
}

function pickField(field: Field, indices: number[]): Field {
  return { x: pick(field.x, indices), y: pick(field.y, indices), z: pick(field.z, indices) }
}

export function fitBoundedIron({
  raw, roll, pitch, yaw, current = null, earthField, fitMotor = false, yawSource = 'mag', maxSamples = 5000,
  starts = [],
}: BoundedFitInput): BoundedFitOutcome {
  if (!earthField || !earthField.every(Number.isFinite) || Math.hypot(...earthField) === 0) {
    return failure('Invalid earth field, check the location')
  }
  if (!raw || raw.x.length === 0) {
    return failure('No compass data')
  }
  if (fitMotor && !current) {
    return failure('No battery current data for motor compensation')
  }
  if (yawSource === 'att' && !yaw) {
    return failure('No attitude yaw data')
  }
  const selection = selectFitSamples({
    raw, roll, pitch, yaw, current, earthField, fitMotor, yawSource, maxSamples,
  })
  const blocker = fitBlocker(selection, 'iron', fitMotor)
  if (blocker !== null) {
    return failure(blocker)
  }
  const problem = new Problem(raw, selection, roll, pitch, current, earthField, yawSource === 'mag', fitMotor)

  const identity = [0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0]
  const startPoints = starts.flatMap((cal) => {
    const p = paramsOf(cal)
    return [p, [...p.slice(0, 3), 1, 1, 1, 0, 0, 0, ...p.slice(9)]]
  }).concat([identity])
  let best: ReturnType<Problem['minimize']> | null = null
  for (const start of startPoints) {
    if (!start.every(Number.isFinite)) {
      continue
    }
    const result = problem.minimize(start)
    if (best === null || result.cost < best.cost) {
      best = result
    }
  }
  if (best === null || !Number.isFinite(best.cost)) {
    return failure('Fit failed: the bounded iron fit did not find a solution')
  }

  const cal = calibrationOf(best.p, fitMotor)
  const { indices, weights } = selection
  const { errors } = calibrationError({
    corrected: applyCalibration(pickField(raw, indices), cal, fitMotor && current ? pick(current, indices) : null),
    roll: pick(roll, indices),
    pitch: pick(pitch, indices),
    yaw: yaw ? pick(yaw, indices) : null,
    earthField,
    yawSource,
  })
  const cost = errors.reduce((sum, error, j) => sum + weights[j] * error * error, 0)
  const violations = rangeViolations(cal)
  const atBounds = best.p.flatMap((value, i) => {
    const tolerance = 1e-9 * (UPPER[i] - LOWER[i])
    return value <= LOWER[i] + tolerance || value >= UPPER[i] - tolerance ? [PARAM_NAMES[i]] : []
  })
  return {
    ok: true,
    fitType: 'iron',
    valid: violations.length === 0,
    violations,
    warnings: rangeWarnings(cal),
    cal,
    // bin weighted, the mean weight is 1
    rmsError: Math.sqrt(cost / indices.length),
    numSamples: indices.length,
    coverage: selection.coverage,
    excitation: selection.excitation,
    iterations: best.iterations,
    converged: best.converged,
    atBounds,
  }
}
