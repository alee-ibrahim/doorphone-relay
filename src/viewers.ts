// Sends the live picture to browsers over WebSocket. This side only sends, so the little of the protocol it
// needs (RFC 6455) is here. The first message says how to decode; every other one is a picture: one byte
// (1 = can be shown on its own), the camera's time in microseconds (8 bytes), and the H.264 itself.
import { createHash } from "node:crypto"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import type { Picture } from "./h264.ts"

export const PROTOCOL = "doorphone.v1"
/** A viewer this many bytes behind skips to the next key picture. */
const SLOW = 1_000_000
const MAX_RECENT = 250
const MAX_RECENT_BYTES = 4_000_000

export function refuse(sock: Duplex, status: string) {
  sock.on("error", () => sock.destroy())
  sock.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => sock.destroy())
  return false
}

function frame(op: number, body: Buffer) {
  const n = body.length
  const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10)
  head[0] = 0x80 | op
  head[1] = n < 126 ? n : n < 65536 ? 126 : 127
  if (head.length === 4) head.writeUInt16BE(n, 2)
  if (head.length === 10) head.writeBigUInt64BE(BigInt(n), 2)
  return Buffer.concat([head, body])
}

function message(p: Picture) {
  const head = Buffer.alloc(9)
  head[0] = p.key ? 1 : 0
  head.writeBigUInt64BE(BigInt(p.micros), 1)
  return frame(2, Buffer.concat([head, p.data]))
}

/** Everybody looking at one ring. */
export class Viewers {
  /** Each viewer, and whether they wait for the next key picture. */
  private all = new Map<Duplex, { waits: boolean }>()
  private codec = ""
  /** Everything since the last key picture, so someone who joins late sees the door at once. */
  private recent: Buffer[] = []
  private recentBytes = 0
  private max: number

  constructor(max: number) {
    this.max = max
  }

  get count() {
    return this.all.size
  }

  /** Completes a browser's WebSocket request. False when it was refused; the socket is closed then. */
  accept(req: IncomingMessage, sock: Duplex) {
    // It may have gone while the caller was checking who it is, and would never say so again.
    if (sock.destroyed || !sock.writable) {
      sock.destroy()
      return false
    }
    const key = String(req.headers["sec-websocket-key"] ?? "")
    const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim())
    const proper = req.method === "GET" && /^websocket$/i.test(req.headers.upgrade ?? "") && req.headers["sec-websocket-version"] === "13"
    if (!proper || !/^[A-Za-z0-9+/]{22}==$/.test(key) || !offered.includes(PROTOCOL)) return refuse(sock, "400 Bad Request")
    if (this.all.size >= this.max) return refuse(sock, "503 Service Unavailable")
    const gone = () => {
      this.all.delete(sock)
      sock.destroy()
    }
    sock.on("error", gone).on("close", gone).on("end", gone)
    // Browsers have nothing to say here but goodbye.
    sock.on("data", (d: Buffer) => (d[0] & 15) === 8 && gone())
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
    sock.write(
      ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, `Sec-WebSocket-Protocol: ${PROTOCOL}`, "", ""].join("\r\n"),
    )
    const viewer = { waits: true }
    this.all.set(sock, viewer)
    if (this.codec) {
      sock.write(this.hello())
      for (const m of this.recent) sock.write(m)
      viewer.waits = this.recent.length === 0
    }
    return true
  }

  show(p: Picture, codec: string) {
    if (codec !== this.codec) {
      this.codec = codec
      this.restart()
      for (const sock of this.all.keys()) sock.write(this.hello())
    }
    const m = message(p)
    if (p.key) this.forget()
    if (p.key || this.recent.length) {
      this.recent.push(m)
      this.recentBytes += m.length
    }
    if (this.recent.length > MAX_RECENT || this.recentBytes > MAX_RECENT_BYTES) this.forget()
    for (const [sock, v] of this.all) {
      // Too slow a line: skip to the next key picture instead of falling further behind.
      if (sock.writableLength > SLOW) v.waits = true
      else if (p.key || !v.waits) {
        v.waits = false
        sock.write(m)
      }
    }
  }

  /** The camera starts anew: nothing more can be shown before its next key picture. */
  restart() {
    this.forget()
    for (const v of this.all.values()) v.waits = true
  }

  private forget() {
    this.recent = []
    this.recentBytes = 0
  }

  /** The ring is over: everybody out. */
  end() {
    for (const sock of this.all.keys()) {
      sock.write(frame(8, Buffer.from([0x03, 0xe8]))) // 1000, a normal end
      sock.end()
      setTimeout(() => sock.destroy(), 1000).unref()
    }
    this.all.clear()
    this.forget()
    this.codec = ""
  }

  private hello() {
    return frame(1, Buffer.from(JSON.stringify({ codec: this.codec })))
  }
}
