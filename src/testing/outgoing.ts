// The calling side of a direct-IP SIP call, for the simulated door phone.
import { EventEmitter } from "node:events"
import { ALLOW, header, random, serialise, type Call, type Remote, type SipMessage, type SipSocket } from "../sip.ts"

type Events = { ringing: []; answered: []; failed: [status: number]; ended: [] }

export class OutgoingCall extends EventEmitter<Events> implements Call {
  readonly callId = `${random()}@simulated`
  readonly peer: string
  state: "calling" | "ringing" | "answered" | "cancelled" | "ended" = "calling"
  private branch = `z9hG4bK${random()}`
  private tag = random(4)
  private fromHeader: string
  private toHeader: string
  private target: string
  private cseq = 1
  private provisional = false
  private cancelSent = false
  private cancelReason = ""
  private timer?: NodeJS.Timeout
  private invite: Buffer
  private sock: SipSocket
  private remote: Remote

  constructor(sock: SipSocket, remote: Remote, name: string, sdp: string) {
    super()
    this.sock = sock
    this.remote = remote
    this.peer = remote.host
    this.target = `sip:${remote.host}:${remote.port}`
    this.toHeader = `<${this.target}>`
    this.fromHeader = `"${name}" <sip:${name}@${sock.ip}>;tag=${this.tag}`
    this.invite = this.request("INVITE", this.branch, [["Content-Type", "application/sdp"]], sdp)
    sock.calls.set(this.callId, this)
    this.ask(500, 0)
  }

  receive(msg: SipMessage, from: Remote) {
    if (msg.method) return this.asked(msg, from)
    if (!header(msg, "cseq").endsWith("INVITE")) return
    const status = msg.status ?? 0
    clearTimeout(this.timer)
    if (status < 200) {
      this.provisional = true
      if (this.state === "cancelled") return this.sendCancel()
      if (status >= 180 && this.state === "calling") {
        this.state = "ringing"
        this.emit("ringing")
      }
      return
    }
    this.toHeader = header(msg, "to")
    if (status >= 300) {
      this.sock.send(this.request("ACK", this.branch), this.remote)
      if (this.state !== "ended") {
        this.finish()
        this.emit("failed", status)
      }
      return
    }
    this.target = /<([^>]+)>/.exec(header(msg, "contact"))?.[1] ?? this.target
    this.sock.send(this.request("ACK", `z9hG4bK${random()}`), this.remote)
    if (this.state === "answered") return // a repeated 200
    if (this.state === "cancelled" || this.state === "ended") {
      // It answered while we were cancelling: accept, then hang up at once.
      this.state = "ended"
      return this.sendBye()
    }
    this.state = "answered"
    this.emit("answered")
  }

  /** Ends the call, whatever it is doing. `reason` goes into the CANCEL's Reason header. */
  stop(reason = "") {
    if (this.state === "answered") {
      this.state = "ended"
      this.sendBye()
    } else if (this.state === "calling" || this.state === "ringing") {
      this.state = "cancelled"
      this.cancelReason = reason
      clearTimeout(this.timer)
      this.sock.forget(this.callId)
      // Before any reply arrives SIP does not allow CANCEL, so it waits for one.
      if (this.provisional) this.sendCancel()
    }
  }

  private asked(msg: SipMessage, from: Remote) {
    if (msg.method === "ACK") return
    if (msg.method === "INVITE") return void this.sock.respond(msg, from, 488, "Not Acceptable Here")
    this.sock.respond(msg, from, 200, "OK")
    if (msg.method === "BYE" && this.state !== "ended") {
      this.finish()
      this.emit("ended")
    }
  }

  private request(method: string, branch: string, extra: [string, string][] = [], body = "") {
    const headers: [string, string][] = [
      ["Via", `SIP/2.0/UDP ${this.sock.ip}:${this.sock.port};rport;branch=${branch}`],
      ["Max-Forwards", "70"],
      ["From", this.fromHeader],
      ["To", this.toHeader],
      ["Call-ID", this.callId],
      ["CSeq", `${this.cseq} ${method}`],
      ["Contact", `<sip:${this.sock.ip}:${this.sock.port}>`],
      ["User-Agent", this.sock.agent],
      ["Allow", ALLOW],
      ...extra,
    ]
    return serialise(`${method} ${this.target} SIP/2.0`, headers, body)
  }

  /** Sends the INVITE, again and again while nothing comes back. */
  private ask(delay: number, waited: number) {
    if (this.state !== "calling" || this.provisional) return
    if (waited >= 32_000) {
      this.finish()
      this.emit("failed", 408)
      return
    }
    this.sock.send(this.invite, this.remote)
    this.timer = setTimeout(() => this.ask(delay * 2, waited + delay), delay)
    this.timer.unref()
  }

  private sendCancel() {
    if (this.cancelSent) return
    this.cancelSent = true
    this.sock.send(this.request("CANCEL", this.branch, this.cancelReason ? [["Reason", this.cancelReason]] : []), this.remote)
  }

  private sendBye() {
    this.cseq++
    this.sock.send(this.request("BYE", `z9hG4bK${random()}`), this.remote)
    this.sock.forget(this.callId)
  }

  private finish() {
    clearTimeout(this.timer)
    this.state = "ended"
    this.sock.forget(this.callId)
  }
}
