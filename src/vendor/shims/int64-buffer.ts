// The part of int64-buffer's Uint64BE that mavlink.js uses: an unsigned big
// endian 64 bit integer read from 8 bytes, converted to a (rounded) number
export class Uint64BE {
  private readonly bytes: ArrayLike<number>

  constructor(bytes: ArrayLike<number>) {
    this.bytes = bytes
  }

  toNumber(): number {
    let value = 0
    for (let i = 0; i < 8; i += 1) {
      value = value * 256 + this.bytes[i]
    }
    return value
  }

  valueOf(): number {
    return this.toNumber()
  }
}

export default { Uint64BE }
