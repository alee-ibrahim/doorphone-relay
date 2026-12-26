import assert from "node:assert/strict"
import { test } from "node:test"
import { Pictures, splitAtStartCodes, type Picture } from "../src/h264.ts"

const hex = (s: string) => Buffer.from(s.replaceAll(" ", ""), "hex")

function rtp(ts: number, last: boolean, body: Buffer, first = 0x80) {
  const head = Buffer.alloc(12)
  head[0] = first
  head[1] = 96 | (last ? 0x80 : 0)
  head.writeUInt32BE(ts, 4)
  return Buffer.concat([head, body])
}

function collect() {
  const out: Picture[] = []
  return { out, pictures: new Pictures((p) => out.push(p)) }
}

test("splits at short and long start codes", () => {
  assert.deepEqual(splitAtStartCodes(hex("00000001 6701 000001 6802 00000001 6503")).map((u) => u.toString("hex")), ["6701", "6802", "6503"])
  assert.deepEqual(splitAtStartCodes(hex("0102")), [])
})

test("settings in one packet (STAP-A) belong to the picture after them", () => {
  const { out, pictures } = collect()
  pictures.push(rtp(0, false, hex("18 0004 674d400d 0002 68e9")))
  pictures.push(rtp(0, true, hex("65aa")))
  assert.equal(pictures.codec, "avc1.4d400d")
  assert.deepEqual(out.map((p) => [p.key, p.data.toString("hex")]), [[true, "00000001674d400d0000000168e90000000165aa"]])
})

test("settings with a time of their own do too", () => {
  const { out, pictures } = collect()
  pictures.push(rtp(0, true, hex("674d400d")))
  pictures.push(rtp(3600, true, hex("65aa")))
  assert.equal(out.length, 1)
  assert.ok(out[0].data.toString("hex").startsWith("00000001674d400d"))
})

test("settings from the camera's description, or from earlier, are put before a key picture without them", () => {
  const out: Picture[] = []
  const pictures = new Pictures((p) => out.push(p), [hex("674d400d"), hex("68e9")])
  assert.equal(pictures.codec, "avc1.4d400d")
  pictures.push(rtp(0, true, hex("65aa")))
  pictures.push(rtp(3600, true, hex("41bb")))
  pictures.push(rtp(7200, false, hex("6742c00d")))
  pictures.push(rtp(7200, true, hex("65cc")))
  pictures.push(rtp(10800, true, hex("65dd")))
  assert.deepEqual(out.map((p) => p.data.toString("hex")), [
    "00000001674d400d0000000168e90000000165aa", "0000000141bb",
    "000000016742c00d0000000168e90000000165cc", "000000016742c00d0000000168e90000000165dd",
  ])
  assert.equal(pictures.codec, "avc1.42c00d")
})

test("a fragment without its beginning is left out", () => {
  const { out, pictures } = collect()
  pictures.push(rtp(0, true, hex("7c45 aaaa")))
  pictures.push(rtp(3600, true, hex("41bb")))
  assert.deepEqual(out.map((p) => p.data.toString("hex")), ["0000000141bb"])
})

test("header extensions, broken lengths and foreign packets", () => {
  const { out, pictures } = collect()
  pictures.push(rtp(0, true, hex("0000 0001 deadbeef 41bb"), 0x90))
  pictures.push(rtp(3600, true, hex("0000 ffff 41cc"), 0x90))
  pictures.push(rtp(7200, true, hex("18 ffff 41"), 0x80))
  pictures.push(hex("00"))
  pictures.push(Buffer.alloc(40))
  assert.deepEqual(out.map((p) => p.data.toString("hex")), ["0000000141bb"])
})

test("pictures out of order keep their own time, which never goes below zero", () => {
  const { out, pictures } = collect()
  for (const ts of [9000, 18000, 13500, 0]) pictures.push(rtp(ts, true, hex("41bb")))
  assert.deepEqual(out.map((p) => p.micros), [0, 100_000, 50_000, 0])
})

test("a picture that never ends is given up, and the next one is fine", () => {
  const { out, pictures } = collect()
  for (let i = 0; i < 40; i++) pictures.push(rtp(0, false, Buffer.concat([hex("41"), Buffer.alloc(60_000)])))
  pictures.push(rtp(3600, true, hex("41bb")))
  assert.deepEqual(out.map((p) => p.data.toString("hex")), ["0000000141bb"])
})
