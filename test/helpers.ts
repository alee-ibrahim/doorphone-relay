import { createSocket } from "node:dgram"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { DoorphoneRelay, type EndReason, type Options, type Ring } from "../src/index.ts"

export const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))

export async function until<T>(what: string, get: () => T, ms = 3000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) {
    const v = get()
    if (v) return v as NonNullable<T>
  }
  throw new Error(`waited too long for: ${what}`)
}

/** A relay on this computer that writes down what happens. */
export async function relayWith(options: Partial<Options> = {}) {
  const relay = new DoorphoneRelay({ address: "127.0.0.1", port: 0, doors: [{ id: "front", address: "127.0.0.1" }], ...options })
  const rings: Ring[] = []
  const ends: [Ring, EndReason][] = []
  const warnings: string[] = []
  relay.on("ring", (ring) => rings.push(ring))
  relay.on("end", (ring, reason) => ends.push([ring, reason]))
  relay.on("warning", (text) => warnings.push(text))
  await relay.listen()
  return { relay, rings, ends, warnings }
}

/** Sends packets written by hand, for what a proper door phone would never send. */
export async function rawPhone(port: number, from = "127.0.0.1") {
  const sock = createSocket("udp4")
  await new Promise<void>((ok) => sock.bind(0, from, ok))
  const heard: string[] = []
  sock.on("message", (b) => heard.push(b.toString()))
  const me = `${from}:${sock.address().port}`
  return {
    heard,
    close: () => sock.close(),
    send: (text: string) => new Promise((ok) => sock.send(text, port, "127.0.0.1", ok)),
    packet: (method: string, call: string, { branch = call, reason = "" } = {}) =>
      [
        `${method} sip:127.0.0.1 SIP/2.0`, `Via: SIP/2.0/UDP ${me};branch=z9hG4bK${branch};rport`, `Contact: <sip:test@${me}>`, "To: <sip:127.0.0.1>",
        `From: <sip:test@${me}>;tag=1`, `Call-ID: ${call}`, `CSeq: 1 ${method}`, ...(reason ? [`Reason: ${reason}`] : []), "Content-Length: 0", "", "",
      ].join("\r\n"),
  }
}

/** An HTTP server that lets everybody look at /door/<ring id>. */
export async function pictureServer(relay: DoorphoneRelay) {
  const server = createServer()
  server.on("upgrade", (req, socket) => relay.handleUpgrade(req, socket, (req.url ?? "").replace("/door/", "")))
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/door/`, close: () => server.close() }
}

export function look(url: string, protocol = "doorphone.v1") {
  const ws = new WebSocket(url, protocol)
  ws.binaryType = "arraybuffer"
  const it = { ws, codec: "", pictures: [] as { key: boolean; micros: number; data: Buffer; at: number }[], opened: false, code: 0 }
  ws.onopen = () => (it.opened = true)
  ws.onclose = (e) => (it.code = e.code)
  ws.onmessage = (e: MessageEvent<string | ArrayBuffer>) => {
    if (typeof e.data === "string") return void (it.codec = JSON.parse(e.data).codec)
    const b = Buffer.from(e.data)
    it.pictures.push({ key: b[0] === 1, micros: Number(b.readBigUInt64BE(1)), data: b.subarray(9), at: Date.now() })
  }
  return it
}
