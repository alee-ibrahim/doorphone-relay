// Reads one camera's H.264 over RTSP (interleaved in the TCP connection), without a password.
import { connect } from "node:net"
import { Pictures, type Picture } from "./h264.ts"

export type CameraAddress = { host: string; port: number; path: string }
const MAX_BUFFER = 4_000_000
const SILENCE_MS = 4000

/** Reads "rtsp://host[:port]/path". */
export function cameraAddress(text: string): CameraAddress {
  const url = new URL(text)
  if (url.protocol !== "rtsp:" || !url.hostname) throw new Error("a camera address must look like rtsp://host:port/path")
  if (url.username || url.password) throw new Error("cameras that ask for a password are not supported")
  return { host: url.hostname, port: Number(url.port || 554), path: `${url.pathname || "/"}${url.search}` }
}

/** Starts watching. Calls `give` for every picture, and `over` once if the stream ends by itself. Returns how to stop. */
export function watch(camera: CameraAddress, give: (p: Picture, codec: string) => void, over: (why: string) => void) {
  const root = `rtsp://${camera.host}:${camera.port}`
  const url = root + camera.path
  let pictures = new Pictures(show)
  const sock = connect({ host: camera.host, port: camera.port, noDelay: true })
  let buf: Buffer = Buffer.alloc(0)
  let seq = 0
  let step: "describe" | "setup" | "play" | "playing" = "describe"
  let channel = 0
  let done = false

  const stop = (why?: string) => {
    if (done) return
    done = true
    sock.destroy()
    if (why) over(why)
  }
  const ask = (method: string, target: string, ...headers: string[]) =>
    sock.write([`${method} ${target} RTSP/1.0`, `CSeq: ${++seq}`, "User-Agent: doorphone-relay", ...headers, "", ""].join("\r\n"))

  sock.setTimeout(SILENCE_MS, () => stop("the camera stopped answering"))
  sock.on("error", (e: NodeJS.ErrnoException) => stop(e.message || e.code || "no connection"))
  sock.on("close", () => stop("the camera closed the stream"))
  sock.on("connect", () => ask("DESCRIBE", url, "Accept: application/sdp"))
  sock.on("data", (d: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d
    if (buf.length > MAX_BUFFER) return stop("the camera sent something unreadable")
    try {
      while (!done && next());
    } catch (e) {
      stop((e as Error).message)
    }
  })

  function show(p: Picture) {
    if (pictures.codec) give(p, pictures.codec)
    else if (p.key) throw new Error("the camera does not say how its picture is encoded (no SPS)")
  }

  /** Handles one packet or reply at the front of the buffer. False when it is not whole yet. */
  function next(): boolean {
    if (!buf.length) return false
    if (buf[0] === 0x24) {
      if (buf.length < 4) return false
      const n = buf.readUInt16BE(2)
      if (buf.length < 4 + n) return false
      if (buf[1] === channel) pictures.push(buf.subarray(4, 4 + n))
      buf = buf.subarray(4 + n)
      return true
    }
    const end = buf.indexOf("\r\n\r\n")
    if (end < 0) return false
    const head = buf.subarray(0, end).toString("latin1")
    const length = Number(/^content-length:\s*(\d+)/im.exec(head)?.[1] ?? 0)
    if (buf.length < end + 4 + length) return false
    const body = buf.subarray(end + 4, end + 4 + length).toString("latin1")
    buf = buf.subarray(end + 4 + length)
    if (head.startsWith("RTSP/")) reply(head, body)
    return true
  }

  function reply(head: string, body: string) {
    const status = Number(head.split(" ")[1])
    if (status !== 200) throw new Error(`the camera answered ${status} to ${step}`)
    const session = /^session:\s*([^;\r\n]+)/im.exec(head)?.[1].trim()
    if (step === "describe") {
      const video = body.split(/\r?\n(?=m=)/).find((s) => s.startsWith("m=video ") && /H264\/90000/i.test(s))
      if (!video) throw new Error("the camera has no H.264 picture")
      const settings = /[;\s]sprop-parameter-sets=([^;\s]+)/i.exec(video)?.[1].split(",") ?? []
      pictures = new Pictures(show, settings.map((s) => Buffer.from(s, "base64")).filter((u) => u.length))
      const control = /^a=control:(\S+)/m.exec(video)?.[1] ?? ""
      const base = /^content-base:\s*(\S+)/im.exec(head)?.[1] ?? `${url}/`
      // Only ever this camera, whatever address the description names.
      const track = /^rtsp:\/\//i.test(control) ? control : base.replace(/\/?$/, "/") + control
      step = "setup"
      ask("SETUP", root + track.replace(/^rtsp:\/\/[^/]+/i, ""), "Transport: RTP/AVP/TCP;unicast;interleaved=0-1")
    } else if (step === "setup") {
      if (!session) throw new Error("the camera gave no session")
      channel = Number(/interleaved=(\d+)/i.exec(head)?.[1] ?? 0)
      step = "play"
      ask("PLAY", url, `Session: ${session}`, "Range: npt=0.000-")
    } else if (step === "play") step = "playing"
  }

  return () => stop()
}
