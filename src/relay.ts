import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import type { IncomingMessage } from "node:http"
import { isIPv4 } from "node:net"
import type { Duplex } from "node:stream"
import { cameraAddress, watch, type CameraAddress } from "./camera.ts"
import { header, SipSocket, type IncomingCall } from "./sip.ts"
import { refuse, Viewers } from "./viewers.ts"

export type Door = {
  /** Your own name for it. Comes back in every ring. */
  id: string
  /** The door phone's IPv4 address. Calls from any other address are ignored. */
  address: string
  /** Its camera, "rtsp://host:port/path". Leave out for a ring without a picture. */
  camera?: string
}

export type Options = {
  doors: Door[]
  /** This computer's IPv4 address, as the door phone calls it. */
  address: string
  /** The address to listen on, when that is another one (behind NAT, in a container). Default: `address`. */
  bind?: string
  /** The UDP port to listen on. Default 5060. */
  port?: number
  /** How long the door phone rings when nobody answers, as set on the door phone. Default 30. */
  ringSeconds?: number
  /** Rings passed on per door in any 60 seconds; the rest are ignored. Default 6. */
  maxRingsPerMinute?: number
  /** Browsers that can look at one ring at once. Default 40. */
  maxViewers?: number
  /**
   * What a call taken back early means when the door phone does not say why. A door phone may cancel all its
   * other calls without a reason once one monitor answers, so the default is "answered-elsewhere".
   */
  earlyCancel?: "answered-elsewhere" | "cancelled"
}

export type Ring = {
  readonly id: string
  /** The `id` of the door. */
  readonly door: string
  /** Milliseconds since 1970, as from Date.now(). */
  readonly startedAt: number
}

/**
 * How a ring ended:
 * - `answered-elsewhere`: another monitor answered
 * - `cancelled`: the door phone took the call back
 * - `timeout`: nobody answered in time
 * - `answered`: `answerAndHangUp()` was called
 * - `closed`: the relay was closed
 */
export type EndReason = "answered-elsewhere" | "cancelled" | "timeout" | "answered" | "closed"

export type RelayEvents = {
  ring: [ring: Ring]
  end: [ring: Ring, reason: EndReason]
  /** Something worth a line in your log: an unknown caller, too many rings, a camera that does not answer. */
  warning: [text: string]
}

type KnownDoor = { id: string; camera?: CameraAddress; rings: number[] }
type Active = { ring: Ring; door: KnownDoor; call: IncomingCall; limit: NodeJS.Timeout; viewers: Viewers; stopCamera?: () => void }

/** A call seen in the last ten minutes is not a new press: a door phone makes up a new Call-ID and branch each time. */
const SEEN_MS = 600_000
const SEEN_MAX = 1000
const CAMERA_TRIES = 8
const WARN_AGAIN_MS = 60_000
/** How long to wait for the door phone to acknowledge our answer before hanging up anyway. */
const ACK_MS = 1000

/** One more monitor for your door phones. It rings, and never answers by itself. */
export class DoorphoneRelay extends EventEmitter<RelayEvents> {
  private sip: SipSocket
  private doors = new Map<string, KnownDoor>()
  private active = new Map<string, Active>()
  /** Answered, and about to be hung up. */
  private answered = new Set<IncomingCall>()
  private seen = new Map<string, number>()
  private warned = new Map<string, number>()
  private ringMs: number
  private perMinute: number
  private maxViewers: number
  private earlyCancel: "answered-elsewhere" | "cancelled"

  constructor(options: Options) {
    super()
    const { doors, address, bind = address, port = 5060, ringSeconds = 30, maxRingsPerMinute = 6, maxViewers = 40 } = options
    if (!isIPv4(address) || address === "0.0.0.0") throw new Error("address must be this computer's IPv4 address, as the door phone calls it")
    if (!isIPv4(bind)) throw new Error("bind must be an IPv4 address")
    if (!(ringSeconds > 0)) throw new Error("ringSeconds must be more than 0")
    if (!doors.length) throw new Error("name at least one door")
    for (const door of doors) {
      if (!isIPv4(door.address)) throw new Error(`door ${door.id}: address must be an IPv4 address`)
      if (this.doors.has(door.address)) throw new Error(`door ${door.id}: another door has the same address`)
      if ([...this.doors.values()].some((d) => d.id === door.id)) throw new Error(`door ${door.id}: another door has the same id`)
      this.doors.set(door.address, { id: door.id, camera: door.camera === undefined ? undefined : cameraAddress(door.camera), rings: [] })
    }
    this.ringMs = ringSeconds * 1000
    this.perMinute = maxRingsPerMinute
    this.maxViewers = maxViewers
    this.earlyCancel = options.earlyCancel ?? "answered-elsewhere"
    this.sip = new SipSocket(address, port, "doorphone-relay", bind)
    this.sip.accept = (host) => this.doors.has(host)
    this.sip.on("refused", (from) => this.warn(`ignored a packet from ${from.host}: not one of the door phones`, "refused"))
    this.sip.on("problem", (text) => this.warn(text))
    this.sip.on("invite", (call) => this.pressed(call, this.doors.get(call.peer)!))
  }

  /** Starts listening. Fails when the port is taken or the address is not this computer's. */
  async listen() {
    await this.sip.listen()
    return this
  }

  /** The UDP port listened on. */
  get port() {
    return this.sip.port
  }

  /** The rings going on now, at most one per door. */
  get rings(): Ring[] {
    return [...this.active.values()].map((a) => a.ring)
  }

  /** How many browsers are looking at a ring. */
  viewers(ringId: string) {
    return this.active.get(ringId)?.viewers.count ?? 0
  }

  /**
   * Answers the ring and hangs up at once, which makes the door phone stop ringing the other monitors.
   * True once the door phone has acknowledged it; false when the ring was already over or it did not reply.
   */
  async answerAndHangUp(ringId: string): Promise<boolean> {
    const a = this.active.get(ringId)
    if (!a?.call.answer()) return false
    const confirmed = new Promise<boolean>((done) => {
      const timer = setTimeout(done, ACK_MS, false)
      const over = (ok: boolean) => {
        clearTimeout(timer)
        done(ok)
      }
      a.call.once("confirmed", () => over(true))
      a.call.once("ended", () => over(false))
    })
    this.answered.add(a.call)
    let ok = false
    try {
      this.end(a, "answered")
    } finally {
      // Whatever a listener of "end" does, the door phone must not be left in a call.
      ok = await confirmed
      a.call.hangup()
      this.answered.delete(a.call)
    }
    return ok
  }

  /**
   * Sends the live picture of a ring to a browser: call this from your HTTP server's "upgrade" event, AFTER
   * checking who is asking. False when it was refused (no such ring, no camera, too many viewers, not a proper
   * request); the socket has been answered and closed then.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, ringId: string): boolean {
    const a = this.active.get(ringId)
    return a?.door.camera ? a.viewers.accept(req, socket) : refuse(socket, "404 Not Found")
  }

  /** Stops listening. The other monitors go on ringing. */
  close() {
    const rings = [...this.active.values()]
    for (const a of rings) this.finish(a, "closed")
    for (const call of this.answered) call.hangup()
    this.sip.close()
    for (const a of rings) this.emit("end", a.ring, "closed")
  }

  private pressed(call: IncomingCall, door: KnownDoor) {
    const now = Date.now()
    const ignore = (why: string) => {
      this.warn(`${door.id}: ${why}, ignored`)
      call.drop()
    }
    if (this.isRepeat(call, now)) return ignore("a call seen before")
    // A door phone makes one call at a time. Another one meanwhile must neither end the ring that is going on nor
    // use up the rings of a minute: its address can be faked on the local network.
    if ([...this.active.values()].some((a) => a.door === door)) return ignore("a second call while it rings")
    door.rings = door.rings.filter((t) => now - t < 60_000)
    if (door.rings.length >= this.perMinute) return ignore("too many rings in a minute")
    try {
      call.ring()
    } catch (e) {
      // Not a ring if the door phone cannot be answered.
      call.drop()
      throw e
    }
    door.rings.push(now)

    const a: Active = {
      ring: Object.freeze({ id: randomUUID(), door: door.id, startedAt: now }),
      door,
      call,
      viewers: new Viewers(this.maxViewers),
      // A door phone that goes quiet must not leave the ring up for ever.
      limit: setTimeout(() => this.end(a, "timeout"), this.ringMs * 1.1),
    }
    this.active.set(a.ring.id, a)
    call.on("cancelled", (reason) => this.end(a, this.whyCancelled(Date.now() - now, reason)))
    call.on("ended", () => this.end(a, "cancelled"))
    this.look(a)
    this.emit("ring", a.ring)
  }

  /** A door phone may cancel in the same way when a monitor answers and when time runs out. The clock tells them apart. */
  private whyCancelled(afterMs: number, reason: string): EndReason {
    const cause = /^SIP\b.*;\s*cause=(\d+)/i.exec(reason)?.[1]
    if (cause === "200") return "answered-elsewhere"
    if (afterMs >= this.ringMs * 0.95) return "timeout"
    return cause ? "cancelled" : this.earlyCancel
  }

  private isRepeat(call: IncomingCall, now: number) {
    for (const [id, t] of this.seen) if (now - t > SEEN_MS || this.seen.size > SEEN_MAX) this.seen.delete(id)
    const branch = /;branch=([^;\s]+)/.exec(header(call.invite, "via"))?.[1]
    const ids = [`call ${call.callId}`, ...(branch ? [`branch ${branch.slice(0, 256)}`] : [])]
    const repeat = ids.some((id) => this.seen.has(id))
    for (const id of ids) this.seen.set(id, now)
    return repeat
  }

  private look(a: Active, tries = 0) {
    if (!a.door.camera || !this.active.has(a.ring.id)) return
    a.stopCamera = watch(
      a.door.camera,
      (picture, codec) => a.viewers.show(picture, codec),
      (why) => {
        this.warn(`${a.door.id}: camera: ${why}`)
        a.stopCamera = undefined
        a.viewers.restart()
        if (tries < CAMERA_TRIES) setTimeout(() => this.look(a, tries + 1), 500 * (tries + 1)).unref()
      },
    )
  }

  private end(a: Active, reason: EndReason) {
    if (this.finish(a, reason)) this.emit("end", a.ring, reason)
  }

  private finish(a: Active, reason: EndReason) {
    if (!this.active.delete(a.ring.id)) return false
    clearTimeout(a.limit)
    a.stopCamera?.()
    a.viewers.end()
    if (reason === "timeout" || reason === "closed") a.call.drop()
    return true
  }

  /** The same kind of warning at most once a minute, so that a flood of packets is not a flood of log lines. */
  private warn(text: string, kind = text) {
    const now = Date.now()
    if (now - (this.warned.get(kind) ?? 0) < WARN_AGAIN_MS) return
    if (this.warned.size >= 200) this.warned.clear()
    this.warned.set(kind, now)
    this.emit("warning", text)
  }
}
