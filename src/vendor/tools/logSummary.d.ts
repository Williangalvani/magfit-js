// Types of the summary logSummary.js builds

import { FitSuitability } from './magfit'

export interface SummaryLocation {
  lat: number
  lon: number
  source: string
}

export interface CompassSuitability extends FitSuitability {
  name: string
}

export interface MagfitSummary {
  compasses: CompassSuitability[]
  current: { name: string, min: number, max: number } | null
  error: string | null
}

export interface GpsSummary {
  instances: unknown[]
  bestFix: number | null
  timeTo3dFix: number | null
  maxSats: number | null
  typicalSats: number | null
  bestHdop: number | null
  location: { lat: number, lon: number } | null
}

export interface LogSummary {
  durationMs: number | null
  startDate: number | null
  firmware: string | null
  vehicle: string | null
  armed: { wasArmed: boolean, armedMs: number }
  gps: GpsSummary
  location: SummaryLocation | null
  magfit: MagfitSummary
}

export const GPS_FIX_NAMES: string[]
export const GPS_FIX_3D: number
export function isFirmwareString(text: string): boolean
