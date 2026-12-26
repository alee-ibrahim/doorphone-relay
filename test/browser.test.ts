// The built package in a real browser: the example server, the pretend devices, and Google Chrome looking.
// Run `pnpm build` first. Playwright's own Chromium has no H.264, so this needs an installed Chrome.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { after, before, test } from "node:test"
import { chromium, type Browser, type Page } from "playwright-core"
import { SimulatedCamera, SimulatedDoorphone, SimulatedMonitor } from "../src/testing/index.ts"
import { sleep, until } from "./helpers.ts"

const PORT = 18080
const SIP_PORT = 15060
let browser: Browser
let page: Page
let camera: SimulatedCamera
let monitor: SimulatedMonitor
let phone: SimulatedDoorphone
let example: ReturnType<typeof spawn>
let output = ""

before(async () => {
  camera = await new SimulatedCamera().listen()
  monitor = await new SimulatedMonitor().listen()
  phone = await new SimulatedDoorphone({
    contacts: [{ name: "relay", host: "127.0.0.1", port: SIP_PORT }, { name: "monitor", host: "127.0.0.1", port: monitor.port }],
  }).listen()
  example = spawn(process.execPath, ["examples/server.mjs"], { env: { ...process.env, PORT: `${PORT}`, SIP_PORT: `${SIP_PORT}`, CAMERA: camera.url } })
  example.stdout!.on("data", (d) => (output += d))
  example.stderr!.on("data", (d) => (output += d))
  await until("the example server", () => output.includes("http://"), 5000)
  browser = await chromium.launch({ channel: "chrome" })
  page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${PORT}/`)
})
after(async () => {
  await browser?.close()
  phone?.close()
  monitor?.close()
  camera?.close()
  if (example?.kill()) await once(example, "exit")
})

/** Colour in the middle of the canvas's top edge, and where the yellow square is. */
const see = () =>
  page.evaluate(() => {
    const canvas = document.querySelector("canvas")!
    const { data } = canvas.getContext("2d")!.getImageData(0, 90, canvas.width, 1)
    let square = -1
    for (let x = 0; x < canvas.width && square < 0; x++) if (data[x * 4] > 200 && data[x * 4 + 2] < 130) square = x
    return { width: canvas.width, height: canvas.height, blue: [data[0], data[1], data[2]], square }
  })

test("a ring shows the moving picture, and answering stops the monitor", async () => {
  phone.press()
  await page.waitForSelector("[data-picture=live]", { timeout: 5000 })
  const positions = new Set<number>()
  let seen = await see()
  for (let i = 0; i < 10; i++) {
    seen = await see()
    positions.add(seen.square)
    await sleep(100)
  }
  assert.deepEqual([seen.width, seen.height], [320, 180])
  assert.ok(seen.blue[2] > 100 && seen.blue[0] < 80, `the background is ${seen.blue}`)
  assert.ok(!positions.has(-1) && positions.size > 4, `the square was seen at ${[...positions]}`)

  await page.click("button")
  await until("the monitor is quiet", () => monitor.state === "idle")
  await page.waitForSelector("[data-picture=none]", { timeout: 3000 })
  await until("the log", () => output.includes("answered"))
})

test("another website cannot open the picture", async () => {
  phone.press()
  await page.waitForSelector("[data-picture=live]", { timeout: 5000 })
  const ring = await page.evaluate(() => document.querySelector("canvas")!.dataset.ring)
  const elsewhere = await browser.newPage()
  const code = await elsewhere.evaluate(
    (url) => new Promise((done) => (new WebSocket(url, "doorphone.v1").onclose = (e) => done(e.code))),
    `ws://127.0.0.1:${PORT}/picture/${ring}`,
  )
  assert.equal(code, 1006)
  phone.giveUp()
})
