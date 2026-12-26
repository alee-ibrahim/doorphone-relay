import assert from "node:assert/strict"
import type { IncomingMessage } from "node:http"
import { PassThrough } from "node:stream"
import { test, type TestContext } from "node:test"
import type { Options } from "../src/index.ts"
import { SimulatedCamera, type SimulatedCameraOptions } from "../src/testing/index.ts"
import { look, pictureServer, rawPhone, relayWith, sleep, until } from "./helpers.ts"

/** A bell that rings, with a camera and somewhere to look at it. */
async function ringing(t: TestContext, camera: SimulatedCameraOptions = {}, options: Partial<Options> = {}) {
  const cam = await new SimulatedCamera(camera).listen()
  const r = await relayWith({ doors: [{ id: "front", address: "127.0.0.1", camera: cam.url }], ...options })
  const phone = await rawPhone(r.relay.port)
  const web = await pictureServer(r.relay)
  t.after(() => {
    phone.close()
    r.relay.close()
    web.close()
    cam.close()
  })
  assert.deepEqual(cam.requests, [], "the camera is left alone until the bell rings")
  const pressed = Date.now()
  await phone.send(phone.packet("INVITE", "a"))
  await until("the ring", () => r.rings.length)
  return { ...r, cam, pressed, url: web.url + r.rings[0].id, base: web.url, stop: () => phone.send(phone.packet("CANCEL", "a")) }
}

for (const keyPictures of ["in-one-unit", "standard"] as const) {
  test(`the picture, key pictures ${keyPictures}: whole, at once for a late viewer, gone with the ring`, async (t) => {
    const { cam, relay, pressed, url, stop } = await ringing(t, { keyPictures })
    const first = look(url)
    await until("pictures", () => first.pictures.length > 30)
    assert.match(first.codec, /^avc1\.4d[0-9a-f]{4}$/)
    assert.ok(first.pictures[0].key)
    assert.ok(first.pictures[0].at - pressed < 500, `the first picture came after ${first.pictures[0].at - pressed} ms`)
    // Settings, settings, picture, each behind its own start code.
    const { data } = first.pictures[0]
    assert.equal(data.subarray(0, 5).toString("hex"), "0000000167")
    assert.ok(data.includes(Buffer.from("0000000168", "hex")) && data.includes(Buffer.from("0000000165", "hex")))
    // In order and 40 ms apart, although the camera's clock wrapped on the way.
    first.pictures.slice(1).forEach((p, i) => assert.equal(p.micros - first.pictures[i].micros, 40_000))
    assert.equal(first.pictures.filter((p) => p.key).length, 2)

    const late = look(url)
    await until("the late viewer", () => late.pictures.length > 1, 300)
    assert.ok(late.pictures[0].key)
    assert.equal(cam.watching, 1, "the camera sees one viewer")
    assert.equal(relay.viewers(relay.rings[0].id), 2)

    await stop()
    await until("both told it is over", () => first.code === 1000 && late.code === 1000)
    await until("the camera is left alone", () => cam.watching === 0)
  })
}

test("no picture for another ring, after the ring, or for something that is not our client", async (t) => {
  const { url, base, stop, ends } = await ringing(t)
  for (const [bad, protocol] of [[base + crypto.randomUUID()], [base], [url, "other"]]) {
    const w = look(bad, protocol)
    await until("refused", () => w.code)
    assert.equal(w.opened, false)
  }
  await stop()
  await until("the end", () => ends.length)
  const later = look(url)
  await until("refused", () => later.code)
  assert.equal(later.opened, false)
})

test("only so many viewers", async (t) => {
  const { url } = await ringing(t, {}, { maxViewers: 1 })
  const first = look(url)
  await until("open", () => first.opened)
  const second = look(url)
  await until("refused", () => second.code)
  assert.equal(second.opened, false)
  first.ws.close()
  await until("closed", () => first.code)
  await sleep(50)
  const third = look(url)
  await until("open", () => third.opened)
})

test("someone who left during the login check takes no place", async (t) => {
  const { relay, rings } = await ringing(t)
  const socket = new PassThrough()
  socket.destroy()
  assert.equal(relay.handleUpgrade({ headers: {} } as IncomingMessage, socket, rings[0].id), false)
  assert.equal(relay.viewers(rings[0].id), 0)
})

test("a camera that drops comes back, and the ring does not mind", async (t) => {
  const { cam, relay, url, warnings } = await ringing(t)
  const viewer = look(url)
  await until("the picture", () => viewer.pictures.length > 2)
  cam.cut()
  const before = viewer.pictures.length
  await until("the picture again", () => viewer.pictures.length > before + 5)
  const restart = viewer.pictures.findIndex((p, i) => i > 0 && p.micros <= viewer.pictures[i - 1].micros)
  assert.ok(viewer.pictures[restart]?.key, "it starts again at a key picture")
  assert.ok(warnings.some((w) => w.startsWith("front: camera: ")))
  assert.equal(relay.rings.length, 1)
})
