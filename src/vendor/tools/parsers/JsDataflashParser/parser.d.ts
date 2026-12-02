// The decoding primitives of DataflashParser that are used from TypeScript

export interface DataflashFormat {
  Type?: number | string
  Name: string
  Format: string
  Columns: string[] | string
}

export default class DataflashParser {
  constructor(send_postMessage?: boolean)

  buffer: ArrayBuffer | null

  data: DataView | null

  offset: number

  FMT: DataflashFormat[]

  parse_type(type: string): number | string | number[]

  get_size_of(type: string): number | undefined

  FORMAT_TO_STRUCT(format: DataflashFormat): Record<string, number | string>

  leapSecondsGPS(year: number, month: number): number
}
