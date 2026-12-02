// The parts of the generated MAVLink library that are used from TypeScript

export interface MavlinkMessage {
  _name: string
  header: { msgId: number, srcSystem: number, srcComponent: number }
  [field: string]: unknown
}

export const mavlink20: {
  nameMap: Record<string, number>
  messages: Record<string, new (...args: unknown[]) => { pack(processor: MAVLink20Processor): number[] }>
}

export class MAVLink20Processor {
  constructor(logger?: unknown, srcSystem?: number, srcComponent?: number)

  decode(buffer: Uint8Array): MavlinkMessage
}
