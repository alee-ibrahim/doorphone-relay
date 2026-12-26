import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { DoorphoneRelay, type Options } from "../src/index.ts"
import { SimulatedDoorphone, SimulatedMonitor } from "../src/testing/index.ts"
import { rawPhone, relayWith, sleep, until } from "./helpers.ts"

/** A door with a monitor on the wall and this relay beside it. */
async function setUp(t: TestContext, options: Partial<Options> = {}, ringSeconds = 30) {
  const r = await relayWith({ ringSeconds, ...options })
  const monitor = await new SimulatedMonitor().listen()
  const phone = await new SimulatedDoorphone({
    ringSeconds,
    contacts: [{ name: "relay", host: "127.0.0.1", port: r.relay.port }, { name: "monitor", host: "127.0.0.1", port: monitor.port }],
  }).listen()
  t.after(() => {
    phone.close()
    monitor.close()
    r.relay.close()
  })
  return { ...r, monitor, phone, leg: (name: string) => phone.legs.find((l) => l.name === name)?.state }
}

test("a press rings at once beside the monitor, and is never answered", async (t) => {
  const { relay, rings, monitor, phone, leg } = await setUp(t)
  const at = Date.now()
  phone.press()
  await until("the ring", () => rings.length)
  assert.ok(Date.now() - at < 300)
  assert.equal(rings[0].door, "front")
  assert.deepEqual(relay.rings, rings)
  await until("both ringing", () => leg("relay") === "ringing" && leg("monitor") === "ringing")
  await sleep(300)
  assert.equal(leg("relay"), "ringing")
  assert.equal(monitor.state, "ringing")
})

test("answered on the monitor", async (t) => {
  const { relay, ends, rings, monitor, phone, leg } = await setUp(t)
  phone.press()
  await until("the monitor", () => monitor.state === "ringing" && rings.length)
  monitor.answer()
  await until("the end", () => ends.length)
  assert.deepEqual(ends, [[rings[0], "answered-elsewhere"]])
  assert.deepEqual(relay.rings, [])
  await until("our call is over", () => leg("relay") === "ended")
  assert.equal(leg("monitor"), "answered")
})

test("nobody answers: the door phone cancels when time runs out", async (t) => {
  const { ends, rings, phone } = await setUp(t, {}, 1)
  phone.press()
  await until("the end", () => ends.length, 2000)
  assert.deepEqual(ends, [[rings[0], "timeout"]])
})

test("a door phone that goes quiet does not leave the ring up", async (t) => {
  const { relay, ends, rings } = await relayWith({ ringSeconds: 0.5 })
  const phone = await rawPhone(relay.port)
  t.after(() => (phone.close(), relay.close()))
  await phone.send(phone.packet("INVITE", "a"))
  await until("the end", () => ends.length, 1500)
  assert.deepEqual(ends, [[rings[0], "timeout"]])
})

test("taken back early: the Reason header decides, then the option", async (t) => {
  for (const [reason, option, expected] of [
    ["", undefined, "answered-elsewhere"],
    ["", "cancelled", "cancelled"],
    ['SIP;cause=200;text="Call completed elsewhere"', "cancelled", "answered-elsewhere"],
    ["SIP ;cause=487", undefined, "cancelled"],
  ] as const) {
    const { ends, phone, rings } = await setUp(t, { earlyCancel: option })
    phone.press()
    await until("the ring", () => rings.length)
    phone.giveUp(reason)
    await until("the end", () => ends.length)
    assert.equal(ends[0][1], expected)
  }
})

test("answerAndHangUp stops the monitor, and works once", async (t) => {
  const { relay, rings, ends, monitor, phone, leg } = await setUp(t)
  phone.press()
  await until("the monitor", () => monitor.state === "ringing" && rings.length)
  assert.equal(await relay.answerAndHangUp(rings[0].id), true)
  assert.deepEqual(ends, [[rings[0], "answered"]])
  await until("the monitor is quiet", () => monitor.state === "idle")
  await until("our call is over", () => leg("relay") === "ended")
  assert.equal(await relay.answerAndHangUp(rings[0].id), false)
  assert.equal(phone.press(), true, "the door phone is free again")
})

test("answering takes a proper offer and gives a proper answer; without an ACK it still hangs up", async (t) => {
  const { relay, rings } = await relayWith()
  const phone = await rawPhone(relay.port)
  t.after(() => (phone.close(), relay.close()))
  const sdp = "v=0\r\nc=IN IP4 127.0.0.1\r\nm=audio 5000 RTP/AVP 96 8\r\na=rtpmap:96 G722/8000\r\nm=video 5002 RTP/AVP 99\r\na=rtpmap:99 H264/90000\r\na=fmtp:99 packetization-mode=1\r\nm=application 5004 RTP/AVP 100\r\n"
  await phone.send(phone.packet("INVITE", "a").replace("Content-Length: 0", `Content-Type: application/sdp\r\nContent-Length: ${sdp.length}`) + sdp)
  await until("the ring", () => rings.length)
  assert.equal(await relay.answerAndHangUp(rings[0].id), false)
  const answer = phone.heard.find((m) => m.startsWith("SIP/2.0 200"))!
  assert.match(answer, /m=audio \d+ RTP\/AVP 8\r\na=recvonly\r\nm=video \d+ RTP\/AVP 99\r\na=rtpmap:99 H264\/90000\r\na=fmtp:99 packetization-mode=1\r\na=recvonly\r\nm=application 0 /)
  const byes = () => phone.heard.filter((m) => m.startsWith("BYE sip:test@"))
  await until("the hang-up", () => byes().length)
  await until("the hang-up again, as nobody replied", () => byes().length === 2)
  await phone.send(phone.packet("x", "a").replace(/^x .*/, "SIP/2.0 200 OK").replace("1 x", "1 BYE"))
  await sleep(700)
  assert.equal(byes().length, 2)
})

test("only the door phones are heard, and rubbish does no harm", async (t) => {
  const { relay, rings, warnings } = await relayWith()
  const stranger = await rawPhone(relay.port, "127.0.0.2")
  const phone = await rawPhone(relay.port)
  t.after(() => (stranger.close(), phone.close(), relay.close()))
  const rubbish = ["", "\r\n\r\n", "INVITE", "INVITE sip:x SIP/2.0\r\n\r\n", "SIP/2.0 200 OK\r\nCall-ID: x\r\n\r\n", "BYE sip:x SIP/2.0\r\n\r\n", "\0".repeat(900)]
  for (const text of [stranger.packet("INVITE", "s"), stranger.packet("OPTIONS", "o"), ...rubbish]) await stranger.send(text)
  for (const text of rubbish) await phone.send(text)
  await sleep(100)
  assert.deepEqual(stranger.heard, [])
  assert.deepEqual(rings, [])
  assert.equal(warnings.filter((w) => w.includes("127.0.0.2")).length, 1, "one line for a flood of packets")

  await phone.send(phone.packet("INVITE", "real"))
  await until("the ring", () => rings.length)
  await phone.send(phone.packet("CANCEL", "another"))
  await stranger.send(stranger.packet("CANCEL", "real"))
  await sleep(50)
  assert.equal(relay.rings.length, 1)
})

test("a packet that cannot be answered leaves nothing behind", async (t) => {
  const { relay, rings, warnings } = await relayWith()
  const phone = await rawPhone(relay.port)
  t.after(() => (phone.close(), relay.close()))
  const sip = relay["sip"]
  const arrive = (call: string, port: number) => {
    const packet = Buffer.from(phone.packet("INVITE", call))
    sip["sock"].emit("message", packet, { address: "127.0.0.1", family: "IPv4", port, size: packet.length })
  }
  arrive("port-0", 0)
  assert.equal(sip.calls.size, 0)
  arrive("bad-port", 70_000)
  assert.ok(warnings.some((w) => w.includes("could not be handled")))
  assert.deepEqual([relay.rings, rings, sip["sending"]], [[], [], 0])
  await phone.send(phone.packet("INVITE", "real"))
  await until("a real ring", () => rings.length)
  assert.deepEqual(relay.rings, rings)
  const closed = new Promise((ok) => sip["sock"].once("close", ok))
  relay.close()
  await closed
})

test("one door phone cannot end another one's ring", async (t) => {
  const { relay, rings, ends } = await relayWith({ doors: [{ id: "front", address: "127.0.0.1" }, { id: "back", address: "127.0.0.2" }] })
  const front = await rawPhone(relay.port)
  const back = await rawPhone(relay.port, "127.0.0.2")
  t.after(() => (front.close(), back.close(), relay.close()))
  await front.send(front.packet("INVITE", "f"))
  await until("the front door", () => rings.length === 1)
  await back.send(back.packet("CANCEL", "f"))
  await back.send(back.packet("INVITE", "b"))
  await until("both doors ring", () => relay.rings.length === 2)
  await front.send(front.packet("CANCEL", "f"))
  await until("the end", () => ends.length)
  assert.deepEqual(relay.rings.map((r) => r.door), ["back"])
})

test("a call played again is not a press", async (t) => {
  const { relay, rings, ends, warnings } = await relayWith()
  const phone = await rawPhone(relay.port)
  t.after(() => (phone.close(), relay.close()))
  await phone.send(phone.packet("INVITE", "first"))
  await until("the ring", () => rings.length)
  await phone.send(phone.packet("CANCEL", "first"))
  await until("the end", () => ends.length)
  await phone.send(phone.packet("INVITE", "first"))
  await phone.send(phone.packet("INVITE", "new-id", { branch: "first" }))
  await until("the warning", () => warnings.some((w) => w.includes("seen before")))
  assert.equal(rings.length, 1)
  await phone.send(phone.packet("INVITE", "second"))
  await until("a real one", () => rings.length === 2)
})

test("a second call while it rings neither ends the ring nor uses up the minute", async (t) => {
  const { relay, rings, ends } = await relayWith({ maxRingsPerMinute: 2 })
  const phone = await rawPhone(relay.port)
  t.after(() => (phone.close(), relay.close()))
  await phone.send(phone.packet("INVITE", "real"))
  await until("the ring", () => rings.length)
  for (let i = 0; i < 150; i++) await phone.send(phone.packet("INVITE", `fake-${i}`))
  await phone.send(phone.packet("CANCEL", "fake-1"))
  await sleep(100)
  assert.deepEqual(relay.rings, rings)
  await phone.send(phone.packet("CANCEL", "real"))
  await until("the end", () => ends.length)
  await phone.send(phone.packet("INVITE", "next"))
  await until("the next ring", () => rings.length === 2)
})

test("too many rings in a minute are left to the monitor", async (t) => {
  const { relay, rings, ends, warnings } = await relayWith({ maxRingsPerMinute: 3 })
  const phone = await rawPhone(relay.port)
  t.after(() => (phone.close(), relay.close()))
  for (let i = 0; i < 3; i++) {
    await phone.send(phone.packet("INVITE", `c${i}`))
    await until("the ring", () => rings.length === i + 1)
    await phone.send(phone.packet("CANCEL", `c${i}`))
    await until("the end", () => ends.length === i + 1)
  }
  await phone.send(phone.packet("INVITE", "one-more"))
  await until("the warning", () => warnings.some((w) => w.includes("too many")))
  assert.equal(rings.length, 3)
})

test("a listener that throws does not leave the door phone in a call", async (t) => {
  const { relay, rings, phone, monitor, leg } = await setUp(t)
  relay.on("end", () => {
    throw new Error("a mistake in somebody's program")
  })
  phone.press()
  await until("the monitor", () => monitor.state === "ringing" && rings.length)
  await assert.rejects(relay.answerAndHangUp(rings[0].id), /a mistake/)
  await until("our call is over", () => leg("relay") === "ended")
})

test("closing while answering still hangs up", async (t) => {
  const { relay, rings } = await relayWith()
  const phone = await rawPhone(relay.port)
  t.after(() => (phone.close(), relay.close()))
  await phone.send(phone.packet("INVITE", "a"))
  await until("the ring", () => rings.length)
  void relay.answerAndHangUp(rings[0].id)
  relay.close()
  await until("the hang-up", () => phone.heard.some((m) => m.startsWith("BYE ")))
})

test("closing ends the rings; the monitor goes on", async (t) => {
  const { relay, rings, ends, monitor, phone } = await setUp(t)
  phone.press()
  await until("the monitor", () => monitor.state === "ringing" && rings.length)
  relay.close()
  assert.deepEqual(ends, [[rings[0], "closed"]])
  await sleep(100)
  assert.equal(monitor.state, "ringing")
})

test("wrong settings and a taken port are refused", async (t) => {
  const make = (o: Partial<Options>) => () => new DoorphoneRelay({ address: "192.0.2.1", doors: [{ id: "a", address: "192.0.2.2" }], ...o })
  assert.throws(make({ address: "0.0.0.0" }), /address/)
  assert.throws(make({ doors: [] }), /at least one/)
  assert.throws(make({ doors: [{ id: "a", address: "door.example" }] }), /IPv4/)
  assert.throws(make({ doors: [{ id: "a", address: "192.0.2.2" }, { id: "b", address: "192.0.2.2" }] }), /same address/)
  assert.throws(make({ doors: [{ id: "a", address: "192.0.2.2" }, { id: "a", address: "192.0.2.3" }] }), /same id/)
  assert.throws(make({ doors: [{ id: "a", address: "192.0.2.2", camera: "http://192.0.2.2/" }] }), /rtsp/)
  assert.throws(make({ doors: [{ id: "a", address: "192.0.2.2", camera: "rtsp://user:pass@192.0.2.2/" }] }), /password/)
  const { relay } = await relayWith()
  t.after(() => relay.close())
  await assert.rejects(relayWith({ port: relay.port }), /EADDRINUSE/)
})
