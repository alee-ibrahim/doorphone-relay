import { createServer, type AddressInfo, type Socket } from "node:net"
import { splitAtStartCodes } from "../h264.ts"
import { CLIP, CLIP_FPS } from "./clip.ts"

export type SimulatedCameraOptions = {
  /** Default 127.0.0.1. */
  address?: string
  /** Default: any free port. */
  port?: number
  /** Default "/stream". */
  path?: string
  /**
   * "in-one-unit" sends each key picture as one fragmented unit with its start codes left inside, as some door
   * phones do; "standard" follows RFC 6184. Default "in-one-unit".
   */
  keyPictures?: "in-one-unit" | "standard"
}

const PIECE = 1000
const START = Buffer.from([0, 0, 0, 1])
const typeOf = (unit: Buffer) => unit[0] & 31

/** The clip's pictures, each as its units. Settings belong to the picture after them. */
const PICTURES = splitAtStartCodes(CLIP).reduce<Buffer[][]>(
  (all, unit) => {
    all[all.length - 1].push(unit)
    if (typeOf(unit) === 1 || typeOf(unit) === 5) all.push([])
    return all
  },
  [[]],
)
PICTURES.pop()

/** A pretend RTSP camera: no password, a made-up moving picture, 25 a second, and a key picture every second. */
export class SimulatedCamera {
  /** Every request so far, "METHOD url". */
  readonly requests: string[] = []
  private open = new Set<Socket>()
  private options: Required<SimulatedCameraOptions>
  private server = createServer((sock) => this.serve(sock))

  constructor(options: SimulatedCameraOptions = {}) {
    this.options = { address: "127.0.0.1", port: 0, path: "/stream", keyPictures: "in-one-unit", ...options }
  }

  async listen() {
    await new Promise<void>((ok, fail) => {
      this.server.once("error", fail)
      this.server.listen(this.options.port, this.options.address, ok)
    })
    return this
  }

  get url() {
    return `rtsp://${this.options.address}:${(this.server.address() as AddressInfo).port}${this.options.path}`
  }

  /** How many are watching. */
  get watching() {
    return this.open.size
  }

  /** Cuts everybody off, as a camera that restarts does. */
  cut() {
    for (const sock of this.open) sock.destroy()
  }

  close() {
    this.server.close()
    this.cut()
  }

  private serve(sock: Socket) {
    let timer: NodeJS.Timeout | undefined
    let text = ""
    this.open.add(sock)
    sock.setNoDelay(true)
    sock.on("error", () => sock.destroy())
    sock.on("close", () => {
      clearInterval(timer)
      this.open.delete(sock)
    })
    sock.on("data", (d) => {
      text += d.toString("latin1")
      for (let end = text.indexOf("\r\n\r\n"); end >= 0; end = text.indexOf("\r\n\r\n")) {
        const request = text.slice(0, end)
        text = text.slice(end + 4)
        if (this.reply(sock, request) === "PLAY") timer ??= this.play(sock)
      }
    })
  }

  private reply(sock: Socket, request: string) {
    const [method, url = ""] = request.split(" ")
    this.requests.push(`${method} ${url}`)
    const cseq = /^cseq:\s*(\d+)/im.exec(request)?.[1] ?? "0"
    const say = (status: string, headers: string[] = [], body = "") =>
      sock.write([`RTSP/1.0 ${status}`, `CSeq: ${cseq}`, ...headers, ...(body ? [`Content-Length: ${body.length}`] : []), "", body].join("\r\n"))
    if (!url.startsWith(this.url)) say("404 Not Found")
    else if (method === "DESCRIBE") {
      const sdp = ["v=0", `o=- 0 0 IN IP4 ${this.options.address}`, "s=-", "t=0 0", "m=video 0 RTP/AVP 96", "a=rtpmap:96 H264/90000", "a=control:track1", ""]
      say("200 OK", [`Content-Base: ${this.url}/`, "Content-Type: application/sdp"], sdp.join("\r\n"))
    } else if (method === "SETUP") say("200 OK", ["Transport: RTP/AVP/TCP;unicast;interleaved=0-1", "Session: 1234;timeout=60"])
    else if (method === "PLAY") {
      say("200 OK", ["Session: 1234"])
      return "PLAY"
    } else say("501 Not Implemented")
  }

  private play(sock: Socket) {
    let seq = 0
    let n = 0
    const next = () => {
      const units = PICTURES[n % PICTURES.length]
      // Starts just before the 32-bit clock wraps, as a real one may.
      const ts = (2 ** 32 - 9000 + (n++ * 90_000) / CLIP_FPS) % 2 ** 32
      const packet = (last: boolean, body: Buffer) => {
        const head = Buffer.alloc(16)
        head[0] = 0x24
        head.writeUInt16BE(12 + body.length, 2)
        head[4] = 0x80
        head[5] = 96 | (last ? 0x80 : 0)
        head.writeUInt16BE(seq++ & 0xffff, 6)
        head.writeUInt32BE(ts, 8)
        sock.write(Buffer.concat([head, body]))
      }
      const send = (unit: Buffer, last: boolean, forced = false) => {
        if (unit.length <= PIECE && !forced) return packet(last, unit)
        for (let at = 1; at < unit.length; at += PIECE) {
          const end = at + PIECE >= unit.length
          const fragment = [(unit[0] & 0x60) | 28, (at === 1 ? 0x80 : 0) | (end ? 0x40 : 0) | typeOf(unit)]
          packet(last && end, Buffer.concat([Buffer.from(fragment), unit.subarray(at, at + PIECE)]))
        }
      }
      // With the start codes left in, the first zero byte is taken for the unit's head, so its type reads as 0.
      if (units.length > 1 && this.options.keyPictures === "in-one-unit") send(Buffer.concat(units.flatMap((u) => [START, u])), true, true)
      else units.forEach((unit, i) => send(unit, i === units.length - 1))
    }
    next()
    return setInterval(next, 1000 / CLIP_FPS)
  }
}
