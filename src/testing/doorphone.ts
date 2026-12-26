import { EventEmitter } from "node:events"
import { SipSocket, type IncomingCall } from "../sip.ts"
import { OutgoingCall } from "./outgoing.ts"

/** One line per thing that happens, for a person or a test to read. */
type Events = { log: [text: string] }

export type Contact = { name: string; host: string; port: number }
/** Where one of the calls of a press stands. */
export type Leg = { name: string; state: "calling" | "ringing" | "answered" | "cancelled" | "ended" }

export type SimulatedDoorphoneOptions = {
  /** The address it calls from. Default 127.0.0.1. */
  address?: string
  /** Everyone it calls at once when the bell is pressed. */
  contacts: Contact[]
  /** Default 30. */
  ringSeconds?: number
  /** Default 60. */
  talkSeconds?: number
}

/**
 * A pretend door phone. One press makes direct-IP SIP calls to all its contacts at the same moment. When one
 * answers, it cancels the others; when nobody does, it cancels them all.
 */
export class SimulatedDoorphone extends EventEmitter<Events> {
  private sip: SipSocket
  private options: SimulatedDoorphoneOptions
  private calls: { name: string; call: OutgoingCall }[] = []
  private busy = false
  private timer?: NodeJS.Timeout

  constructor(options: SimulatedDoorphoneOptions) {
    super()
    this.options = options
    this.sip = new SipSocket(options.address ?? "127.0.0.1", 0, "simulated-doorphone")
    this.sip.on("problem", (text) => this.emit("log", text))
  }

  async listen() {
    await this.sip.listen()
    return this
  }

  /** The calls of the last press. */
  get legs(): Leg[] {
    return this.calls.map(({ name, call }) => ({ name, state: call.state }))
  }

  /** Presses the bell. False when it is already ringing or talking: a second press does nothing then. */
  press(): boolean {
    if (this.busy) return false
    this.busy = true
    const { contacts, ringSeconds = 30, talkSeconds = 60 } = this.options
    const sdp = offer(this.sip.ip)
    this.calls = contacts.map(({ name, host, port }) => ({ name, call: new OutgoingCall(this.sip, { host, port }, "doorphone", sdp) }))
    for (const { name, call } of this.calls) {
      call.on("ringing", () => this.emit("log", `${name} is ringing`))
      call.on("failed", (status) => status !== 487 && this.emit("log", `${name} failed: ${status}`))
      call.on("ended", () => {
        this.emit("log", `${name} hung up`)
        this.finish()
      })
      call.on("answered", () => {
        this.emit("log", `${name} answered, the others are cancelled`)
        for (const other of this.calls) if (other.call !== call) other.call.stop()
        this.after(talkSeconds, "talk time is over")
      })
    }
    this.after(ringSeconds, "nobody answered")
    return true
  }

  /** Takes the calls back before their time. `reason` is sent as the CANCEL's Reason header (RFC 3326). */
  giveUp(reason = "") {
    this.finish(reason)
  }

  close() {
    this.finish()
    this.sip.close()
  }

  private after(seconds: number, why: string) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.emit("log", why)
      this.finish()
    }, seconds * 1000)
  }

  private finish(reason = "") {
    clearTimeout(this.timer)
    this.busy = false
    for (const { call } of this.calls) call.stop(reason)
  }
}

/** A pretend monitor, for the one that is already on the wall. It rings until `answer()`. */
export class SimulatedMonitor extends EventEmitter<Events> {
  private sip: SipSocket
  private call?: IncomingCall

  constructor(address = "127.0.0.1", port = 0) {
    super()
    this.sip = new SipSocket(address, port, "simulated-monitor")
    this.sip.on("invite", (call) => {
      this.call = call
      call.ring()
      this.emit("log", "ringing")
      call.on("cancelled", () => this.emit("log", "stopped ringing"))
    })
  }

  async listen() {
    await this.sip.listen()
    return this
  }

  get port() {
    return this.sip.port
  }

  get state(): "idle" | "ringing" | "answered" {
    return !this.call || this.call.state === "ended" ? "idle" : this.call.state
  }

  /** Someone picks up. False when it is not ringing. */
  answer() {
    return this.call?.answer() ?? false
  }

  hangUp() {
    this.call?.hangup()
  }

  close() {
    this.sip.close()
  }
}

/** Two sound codecs and H.264, as RFC 4566 and RFC 6184 write them. No sound or picture is ever sent in the call. */
const offer = (ip: string) =>
  [
    "v=0", `o=- ${Date.now()} 1 IN IP4 ${ip}`, "s=-", `c=IN IP4 ${ip}`, "t=0 0",
    "m=audio 30000 RTP/AVP 0 8", "a=rtpmap:0 PCMU/8000", "a=rtpmap:8 PCMA/8000", "a=sendrecv",
    "m=video 30002 RTP/AVP 96", "a=rtpmap:96 H264/90000", "a=fmtp:96 packetization-mode=1;profile-level-id=42e01f", "a=sendonly", "",
  ].join("\r\n")
