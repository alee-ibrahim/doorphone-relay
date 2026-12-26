// A very small SIP user agent over UDP: enough to be called by a door phone directly, by address, the way a
// door phone calls its monitors. Not a general SIP stack.
import { randomBytes } from "node:crypto"
import { createSocket, type Socket } from "node:dgram"
import { EventEmitter } from "node:events"
import { answerSdp } from "./sdp.ts"

export type SipMessage = {
  method?: string
  status?: number
  reason?: string
  headers: [string, string][]
  body: string
}
export type Remote = { host: string; port: number }

const COMPACT: Record<string, string> = { i: "call-id", f: "from", t: "to", v: "via", m: "contact", l: "content-length", c: "content-type" }
export const ALLOW = "INVITE, ACK, CANCEL, BYE, OPTIONS, INFO"
export const random = (bytes = 8) => randomBytes(bytes).toString("hex")

export function parse(buf: Buffer): SipMessage | null {
  const text = buf.toString("utf8")
  const cut = text.indexOf("\r\n\r\n")
  if (cut < 0) return null
  const lines = text.slice(0, cut).split("\r\n")
  const start = lines.shift() ?? ""
  const headers: [string, string][] = []
  for (const line of lines) {
    if (/^[ \t]/.test(line) && headers.length) {
      headers[headers.length - 1][1] += ` ${line.trim()}`
      continue
    }
    const at = line.indexOf(":")
    if (at < 0) continue
    const name = line.slice(0, at).trim().toLowerCase()
    headers.push([COMPACT[name] ?? name, line.slice(at + 1).trim()])
  }
  const body = text.slice(cut + 4)
  if (start.startsWith("SIP/2.0 ")) {
    const [, status, ...reason] = start.split(" ")
    return { status: Number(status), reason: reason.join(" "), headers, body }
  }
  return { method: start.split(" ")[0], headers, body }
}

export const header = (m: SipMessage, name: string) => m.headers.find(([n]) => n === name)?.[1] ?? ""

export function serialise(start: string, headers: [string, string][], body = "") {
  const all: [string, string][] = [...headers, ["Content-Length", String(Buffer.byteLength(body))]]
  return Buffer.from(`${start}\r\n${all.map(([n, v]) => `${n}: ${v}`).join("\r\n")}\r\n\r\n${body}`)
}

/** A call this socket knows, whichever side made it. */
export interface Call {
  state: string
  /** The address of the other side. Nobody else can speak in this call. */
  readonly peer: string
  receive(msg: SipMessage, from: Remote): void
}

/** Calls kept at once. A door phone has one or two; more is somebody flooding its address. */
const MAX_CALLS = 100
const MAX_CALL_ID = 256
/** Late repeats of a finished call still need an answer, so it is kept this long (64 x T1, RFC 3261). */
const KEEP_MS = 32_000

type SocketEvents = { invite: [IncomingCall]; refused: [Remote]; problem: [string] }

export class SipSocket extends EventEmitter<SocketEvents> {
  readonly calls = new Map<string, Call>()
  /** The address others call. */
  readonly ip: string
  port: number
  readonly agent: string
  /** Leave unset to accept everyone. */
  accept?: (host: string) => boolean
  private bind: string
  private open = false
  /** Packets on their way out. */
  private sending = 0
  private sock: Socket = createSocket("udp4")

  /** `ip` is the address others call; `bind` the one listened on, when it is another one (behind NAT, in a container). */
  constructor(ip: string, port: number, agent: string, bind = ip) {
    super()
    this.ip = ip
    this.port = port
    this.agent = agent
    this.bind = bind
    this.sock.on("message", (buf, from) => {
      try {
        this.receive(buf, { host: from.address, port: from.port })
      } catch (e) {
        // One bad packet must not take the bell down.
        this.emit("problem", `a packet could not be handled: ${(e as Error).message}`)
      }
    })
  }

  async listen() {
    await new Promise<void>((ok, fail) => {
      this.sock.once("error", fail)
      this.sock.bind(this.port, this.bind, () => {
        this.sock.off("error", fail)
        ok()
      })
    })
    this.sock.on("error", (e) => this.emit("problem", `SIP socket: ${e.message}`))
    this.open = true
    this.port = this.sock.address().port
    return this
  }

  send(buf: Buffer, to: Remote) {
    if (!this.open) return
    this.sock.send(buf, to.port, to.host, (e) => {
      this.sending--
      if (!this.open) this.closeWhenSent()
      else if (e) this.emit("problem", `could not send to ${to.host}: ${e.message}`)
    })
    // Only now: send() throws at once when it does not take the packet, and never calls back then.
    this.sending++
  }

  /** Hears nothing more at once; what was already sent still leaves. */
  close() {
    if (!this.open) return
    this.open = false
    this.closeWhenSent()
  }

  private closeWhenSent() {
    if (!this.sending) this.sock.close()
  }

  respond(req: SipMessage, to: Remote, status: number, reason: string, extra: [string, string][] = [], body = "", toTag?: string) {
    const toHeader = header(req, "to")
    const headers: [string, string][] = [
      ...req.headers.filter(([n]) => n === "via").map(([, v]): [string, string] => ["Via", v]),
      ["From", header(req, "from")],
      ["To", toTag && !/;tag=/.test(toHeader) ? `${toHeader};tag=${toTag}` : toHeader],
      ["Call-ID", header(req, "call-id")],
      ["CSeq", header(req, "cseq")],
      ["User-Agent", this.agent],
      ...extra,
    ]
    const buf = serialise(`SIP/2.0 ${status} ${reason}`, headers, body)
    this.send(buf, to)
    return buf
  }

  forget(callId: string) {
    setTimeout(() => this.calls.delete(callId), KEEP_MS).unref()
  }

  private receive(buf: Buffer, from: Remote) {
    // Port 0 cannot be answered; only a made-up packet has it.
    if (!this.open || from.port === 0) return
    if (this.accept && !this.accept(from.host)) return void this.emit("refused", from)
    const msg = parse(buf)
    if (!msg) return
    const id = header(msg, "call-id")
    if (!id || id.length > MAX_CALL_ID) return
    const call = this.calls.get(id)
    if (call) {
      if (call.peer === from.host) call.receive(msg, from)
      return
    }
    if (msg.method === "INVITE") {
      if (this.calls.size >= MAX_CALLS) {
        // Finished ones make room, the oldest first; a call still going on is never pushed out.
        const over = [...this.calls].find(([, c]) => c.state === "ended")
        if (!over) return
        this.calls.delete(over[0])
      }
      const incoming = new IncomingCall(this, msg, from)
      this.calls.set(id, incoming)
      this.emit("invite", incoming)
    } else if (msg.method === "OPTIONS") {
      this.respond(msg, from, 200, "OK", [["Allow", ALLOW]], "", random(4))
    } else if (msg.method && msg.method !== "ACK") {
      this.respond(msg, from, 481, "Call Does Not Exist", [], "", random(4))
    }
  }
}

type CallEvents = {
  /** Taken back before we answered. Carries the CANCEL's Reason header (RFC 3326), or "". */
  cancelled: [reason: string]
  /** Our answer was acknowledged. */
  confirmed: []
  /** The other side hung up. */
  ended: []
}

export class IncomingCall extends EventEmitter<CallEvents> implements Call {
  readonly callId: string
  readonly peer: string
  readonly invite: SipMessage
  state: "ringing" | "answered" | "ended" = "ringing"
  private tag = random(4)
  /** What a repeated INVITE is answered with. */
  private last?: Buffer
  private timer?: NodeJS.Timeout
  private sock: SipSocket
  private remote: Remote

  constructor(sock: SipSocket, invite: SipMessage, remote: Remote) {
    super()
    this.sock = sock
    this.invite = invite
    this.remote = remote
    this.callId = header(invite, "call-id")
    this.peer = remote.host
  }

  ring() {
    this.sock.respond(this.invite, this.remote, 100, "Trying")
    this.last = this.sock.respond(this.invite, this.remote, 180, "Ringing", this.contact(), "", this.tag)
  }

  answer() {
    if (this.state !== "ringing") return false
    this.state = "answered"
    const headers: [string, string][] = [...this.contact(), ["Content-Type", "application/sdp"]]
    this.last = this.sock.respond(this.invite, this.remote, 200, "OK", headers, answerSdp(this.invite.body, this.sock.ip), this.tag)
    this.repeat(this.last)
    return true
  }

  /** Take no further part, silently. */
  drop() {
    this.last = undefined
    this.finish()
  }

  hangup() {
    if (this.state !== "answered") return
    const ours = (name: string) => header(this.invite, name)
    const contact = /<([^>]+)>/.exec(ours("contact"))?.[1] ?? `sip:${this.remote.host}:${this.remote.port}`
    const bye = serialise(`BYE ${contact} SIP/2.0`, [
      ["Via", `SIP/2.0/UDP ${this.sock.ip}:${this.sock.port};rport;branch=z9hG4bK${random()}`],
      ["Max-Forwards", "70"],
      ["From", `${ours("to")};tag=${this.tag}`],
      ["To", ours("from")],
      ["Call-ID", this.callId],
      ["CSeq", "1 BYE"],
    ])
    this.finish()
    this.sock.send(bye, this.remote)
    this.repeat(bye)
  }

  receive(msg: SipMessage, from: Remote) {
    if (msg.method === "INVITE") {
      if (this.last) this.sock.send(this.last, from)
      return
    }
    if (msg.method === "ACK") {
      if (this.state !== "answered") return
      clearInterval(this.timer)
      this.emit("confirmed")
      return
    }
    if (!msg.method) {
      // The reply to our BYE.
      if (/\bBYE$/i.test(header(msg, "cseq"))) clearInterval(this.timer)
      return
    }
    this.sock.respond(msg, from, 200, "OK", [], "", this.tag)
    if (msg.method === "CANCEL" && this.state === "ringing") {
      this.last = this.sock.respond(this.invite, this.remote, 487, "Request Terminated", [], "", this.tag)
      this.finish()
      this.emit("cancelled", header(msg, "reason"))
    } else if (msg.method === "BYE" && this.state !== "ended") {
      this.finish()
      this.emit("ended")
    }
  }

  private contact(): [string, string][] {
    return [["Contact", `<sip:${this.sock.ip}:${this.sock.port}>`]]
  }

  /** UDP loses packets: sent again every half second until it is acknowledged, for at most five seconds. */
  private repeat(buf: Buffer) {
    let tries = 0
    clearInterval(this.timer)
    this.timer = setInterval(() => {
      if (++tries > 10) return clearInterval(this.timer)
      this.sock.send(buf, this.remote)
    }, 500)
    this.timer.unref()
  }

  private finish() {
    if (this.state === "ended") return
    clearInterval(this.timer)
    this.state = "ended"
    this.sock.forget(this.callId)
  }
}
