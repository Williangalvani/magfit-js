import { LogSummary } from '../logSummary'

export interface LogReader {
  size: number
  read(start: number, end: number): Promise<ArrayBuffer>
}

export interface SummarizeOptions {
  chunkSize?: number
  onProgress?: ((fraction: number) => void) | null
  isCancelled?: (() => boolean) | null
  fallbackLocation?: { lat: number, lon: number } | null
}

export function isTlogName(name: string): boolean
export function blobReader(blob: Blob): LogReader
// Resolves to null if cancelled
export function summarizeLog(reader: LogReader, name: string, options?: SummarizeOptions): Promise<LogSummary | null>
