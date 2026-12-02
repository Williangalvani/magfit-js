// Parameter values logged during a log (dataflash PARM or tlog PARAM_VALUE),
// with the semantics of UAVLogViewer's ParamSeeker that MagFitTool relies on
export type ParamChange = [time: number, name: string, value: number]

export default class ParamTimeline {
  readonly changes: ParamChange[]

  readonly lastValues: Record<string, number> = {}

  private readonly changed = new Set<string>()

  constructor(changes: ParamChange[]) {
    this.changes = changes
    for (const [, name, value] of changes) {
      if (name in this.lastValues && this.lastValues[name] !== value) {
        this.changed.add(name)
      }
      this.lastValues[name] = value
    }
  }

  changedDuringLog(name: string): boolean {
    return this.changed.has(name)
  }

  // Value in use at each of times: the latest value logged at or before that
  // time, or the first logged value for times before it was first logged.
  // null if the param is not in the log.
  valuesAt(name: string, times: number[]): number[] | null {
    const changes = this.changes.filter((change) => change[1] === name).sort((a, b) => a[0] - b[0])
    if (changes.length === 0) {
      return null
    }
    return times.map((time) => {
      let lo = 0
      let hi = changes.length
      while (lo < hi) {
        const mid = lo + hi >> 1
        if (changes[mid][0] <= time) {
          lo = mid + 1
        } else {
          hi = mid
        }
      }
      return changes[Math.max(lo - 1, 0)][2]
    })
  }
}
