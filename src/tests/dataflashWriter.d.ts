import type { LogReader } from '../vendor/tools/parsers/summarizeLog'

// Format characters and comma separated columns by message name
export type Formats = Record<string, [string, string]>

export class DataflashWriter {
  format(name: string, format: string, columns: string): this

  write(name: string, values: Record<string, number | string>): this

  raw(bytes: number[]): this

  toArrayBuffer(): ArrayBuffer
}

export function bufferReader(buffer: ArrayBuffer): LogReader
export const FORMATS: Formats
export const OLD_FORMATS: Formats
export function writerWith(formats: Formats): DataflashWriter
