import type { LogReader } from './vendor/tools/parsers/summarizeLog'

const HTTP_PARTIAL_CONTENT = 206

// A stalled request would otherwise hang the scan or fit. Larger ranges get more time, so a 4 MiB chunk gets 60 s
// and still reads on a link of about 0.6 Mbit/s.
export const RANGE_TIMEOUT_MS = 30_000
export const RANGE_TIMEOUT_MS_PER_MIB = 15_000

const MIB = 1024 * 1024

// minimumMs: the timeout of small ranges
export function rangeTimeout(bytes: number, minimumMs = RANGE_TIMEOUT_MS): number {
  return Math.max(minimumMs, Math.ceil(bytes / MIB * RANGE_TIMEOUT_MS_PER_MIB))
}

interface RequestSignal {
  signal: AbortSignal
  timedOut: () => boolean
  done: () => void
}

// Not in the TypeScript DOM types yet, nor in older browsers
const Signals = AbortSignal as typeof AbortSignal & { any?: (signals: AbortSignal[]) => AbortSignal }

// The caller's signal combined with a timeout
function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): RequestSignal {
  if (typeof Signals.any === 'function' && typeof Signals.timeout === 'function') {
    const timeout = Signals.timeout(timeoutMs)
    return {
      signal: signal ? Signals.any([signal, timeout]) : timeout,
      timedOut: () => timeout.aborted,
      done: () => undefined,
    }
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  function abort(): void {
    controller.abort()
  }
  if (signal?.aborted) {
    abort()
  }
  signal?.addEventListener('abort', abort)
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    done: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    },
  }
}

// Reader for the vendored summarizers over HTTP Range requests. size is the
// size the log had when it was listed, so a log that is still being written
// is only read up to there.
export default function httpRangeReader(
  url: string,
  size: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  // of small ranges, larger ones get more (rangeTimeout())
  timeoutMs = RANGE_TIMEOUT_MS,
): LogReader {
  return {
    size,
    async read(start: number, end: number): Promise<ArrayBuffer> {
      if (end <= start) {
        return new ArrayBuffer(0)
      }
      const request = requestSignal(signal, rangeTimeout(end - start, timeoutMs))
      let buffer: ArrayBuffer
      try {
        const response = await fetchImpl(url, {
          headers: { Range: `bytes=${start}-${end - 1}` }, signal: request.signal,
        })
        if (response.status !== HTTP_PARTIAL_CONTENT) {
          throw new Error(`Range request failed: HTTP ${response.status} ${response.statusText}`)
        }
        buffer = await response.arrayBuffer()
      } catch (error) {
        if (request.timedOut() && !signal?.aborted) {
          throw new Error('Range request timed out')
        }
        throw error
      } finally {
        request.done()
      }
      if (buffer.byteLength !== end - start) {
        throw new Error(`Range request returned ${buffer.byteLength} bytes instead of ${end - start}`)
      }
      return buffer
    },
  }
}
