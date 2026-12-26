// Puts a camera's packets (RTP, H.264, RFC 6184) back together into whole pictures.
//
// Some door phones send each key picture (its settings and the picture itself) as ONE fragmented unit that
// still has its Annex B start codes inside. The first zero byte then sits where the unit's type belongs, so
// it looks like a unit of type 0. Players throw such units away and show nothing. Here they are split at
// their start codes, and everything after that is ordinary.

/** One picture. `key`: it can be shown without the ones before it. `data` is H.264 with start codes (Annex B). */
export type Picture = { key: boolean; data: Buffer; micros: number }

const START = Buffer.from([0, 0, 0, 1])
const MAX_PICTURE = 2_000_000
const typeOf = (unit: Buffer) => unit[0] & 31

export class Pictures {
  /** What a browser's decoder needs to know, "avc1.PPCCLL", once the camera's settings have been seen. */
  codec = ""
  private parts: Buffer[] = []
  private fragment?: { head: number; parts: Buffer[] }
  private size = 0
  private ts = -1
  private clock = 0
  /** The latest settings, for a camera that does not repeat them with every key picture. */
  private settings: Buffer[] = []
  private give: (p: Picture) => void

  /** `settings`: the ones the camera's description names, if any. */
  constructor(give: (p: Picture) => void, settings: Buffer[] = []) {
    this.give = give
    this.settings = settings
    for (const u of settings) this.readCodec(u)
  }

  /** Takes one RTP packet. */
  push(packet: Buffer) {
    if (packet.length < 13 || packet[0] >> 6 !== 2) return
    let at = 12 + (packet[0] & 15) * 4
    if (packet[0] & 16) at += packet.length >= at + 4 ? 4 + packet.readUInt16BE(at + 2) * 4 : packet.length
    if (at + 1 >= packet.length) return
    const ts = packet.readUInt32BE(4)
    if (ts !== this.ts) {
      this.finish()
      // The camera's clock runs at 90 kHz and may wrap; a small step back is a picture sent out of order.
      if (this.ts >= 0) this.clock = Math.max(0, this.clock + ((ts - this.ts) | 0))
      this.ts = ts
    }
    const body = packet.subarray(at)
    this.size += body.length
    if (this.size > MAX_PICTURE) return this.drop()
    const type = typeOf(body)
    if (type === 28) this.piece(body)
    else if (type === 24) this.several(body)
    else if (type >= 1 && type <= 23) this.unit(body)
    if (packet[1] & 0x80) this.finish()
  }

  /** A piece of a unit too big for one packet (FU-A). */
  private piece(b: Buffer) {
    if (b.length < 3) return
    if (b[1] & 0x80) this.fragment = { head: (b[0] & 0xe0) | (b[1] & 31), parts: [] }
    if (!this.fragment) return
    this.fragment.parts.push(b.subarray(2))
    if (!(b[1] & 0x40)) return
    const { head, parts } = this.fragment
    this.fragment = undefined
    const whole = Buffer.concat([Buffer.from([head]), ...parts])
    if ((head & 31) === 0) for (const u of splitAtStartCodes(whole)) this.unit(u)
    else this.unit(whole)
  }

  /** Several small units in one packet (STAP-A). */
  private several(b: Buffer) {
    for (let at = 1; at + 2 < b.length; ) {
      const n = b.readUInt16BE(at)
      if (n === 0 || at + 2 + n > b.length) return
      this.unit(b.subarray(at + 2, at + 2 + n))
      at += 2 + n
    }
  }

  private unit(u: Buffer) {
    if (!u.length) return
    this.readCodec(u)
    this.parts.push(Buffer.from(u))
  }

  private readCodec(u: Buffer) {
    if (typeOf(u) === 7 && u.length > 3) this.codec = `avc1.${u.subarray(1, 4).toString("hex")}`
  }

  private finish() {
    this.fragment = undefined
    this.size = 0
    let units = this.parts
    this.parts = []
    if (!units.some((u) => typeOf(u) === 1 || typeOf(u) === 5)) {
      // Settings sent on their own belong to the picture that follows.
      if (units.length >= 16) return
      this.parts = units
      this.size = units.reduce((sum, u) => sum + u.length, 0)
      return
    }
    // SPS (7) before PPS (8), as a decoder wants them.
    this.settings = [7, 8].flatMap((type) => {
      const now = units.filter((u) => typeOf(u) === type)
      return now.length ? now : this.settings.filter((u) => typeOf(u) === type)
    })
    const key = units.some((u) => typeOf(u) === 5)
    if (key) units = [...this.settings, ...units.filter((u) => typeOf(u) !== 7 && typeOf(u) !== 8)]
    this.give({
      key,
      data: Buffer.concat(units.flatMap((u) => [START, u])),
      micros: Math.round((this.clock * 100) / 9),
    })
  }

  private drop() {
    this.fragment = undefined
    this.parts = []
  }
}

/** Splits at start codes (00 00 01 or 00 00 00 01). */
export function splitAtStartCodes(b: Buffer): Buffer[] {
  const out: Buffer[] = []
  let start = -1
  for (let i = 0; i + 2 < b.length; i++) {
    if (b[i] || b[i + 1] || b[i + 2] !== 1) continue
    if (start >= 0) out.push(b.subarray(start, b[i - 1] === 0 ? i - 1 : i))
    start = i + 3
    i += 2
  }
  if (start >= 0) out.push(b.subarray(start))
  return out.filter((u) => u.length > 0)
}
