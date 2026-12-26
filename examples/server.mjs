// A small page that shows the ring and the picture. For trying things out on your own computer only: it has NO
// LOGIN and listens on 127.0.0.1. In your own program, check who is asking in the three places marked below.
//
//   pnpm install && pnpm build
//   node examples/server.mjs          then open http://127.0.0.1:8080
//   node dist/testing/cli.js          in a second terminal: a pretend door phone, press Enter to ring
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { DoorphoneRelay } from "doorphone-relay"

const { PORT = "8080", SIP_PORT = "5060", ADDRESS = "127.0.0.1", DOOR = "127.0.0.1", CAMERA = "rtsp://127.0.0.1:8554/stream" } = process.env

const relay = new DoorphoneRelay({ address: ADDRESS, port: Number(SIP_PORT), doors: [{ id: "front", address: DOOR, camera: CAMERA }] })
const listeners = new Set()
const tell = () => {
  for (const res of listeners) res.write(`data: ${JSON.stringify(relay.rings)}\n\n`)
}
relay.on("ring", (ring) => (console.log(`${ring.door} rings`), tell()))
relay.on("end", (ring, reason) => (console.log(`${ring.door} stopped: ${reason}`), tell()))
relay.on("warning", (text) => console.warn(text))
await relay.listen()

const PAGE = `<!doctype html><meta charset="utf-8"><title>Door</title>
<h1>Nobody at the door</h1><canvas width="320" height="180"></canvas><p><button hidden>Stop ringing</button></p>
<script type="module">
import { playDoor } from "/browser.js"
const [title, canvas, button] = ["h1", "canvas", "button"].map((s) => document.querySelector(s))
let stop
new EventSource("/events").onmessage = (e) => {
  const [ring] = JSON.parse(e.data)
  if (ring?.id === canvas.dataset.ring) return
  title.textContent = ring ? "Someone is at the door: " + ring.door : "Nobody at the door"
  button.hidden = !ring
  stop?.()
  canvas.dataset.ring = ring?.id ?? ""
  canvas.dataset.picture = "none"
  if (ring) stop = playDoor({ canvas, url: "ws://" + location.host + "/picture/" + ring.id, onState: (s) => (canvas.dataset.picture = s) })
}
button.onclick = () => fetch("/stop/" + canvas.dataset.ring, { method: "POST" })
</script>`

// Fixed, not taken from the request's own Host header, which the asking website can choose.
const ORIGINS = [`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]
const ours = (req) => ORIGINS.includes(req.headers.origin)

const server = createServer(async (req, res) => {
  if (req.url === "/") return res.writeHead(200, { "content-type": "text/html" }).end(PAGE)
  if (req.url === "/browser.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(await readFile(new URL("../dist/browser.js", import.meta.url)))
  if (req.url === "/events") {
    // 1. Check who is asking.
    res.writeHead(200, { "content-type": "text/event-stream" }).write(`data: ${JSON.stringify(relay.rings)}\n\n`)
    listeners.add(res)
    return req.on("close", () => listeners.delete(res))
  }
  if (req.method === "POST" && req.url.startsWith("/stop/") && ours(req)) {
    // 2. Check who is asking. If your program opens a door, this is also where it would, after its own checks.
    const stopped = await relay.answerAndHangUp(req.url.slice(6))
    return res.end(String(stopped))
  }
  res.writeHead(404).end()
})
server.on("upgrade", (req, socket) => {
  // First of all: without this, someone who hangs up at the wrong moment stops the whole program.
  socket.on("error", () => socket.destroy())
  // 3. Check who is asking. Browsers let any website open a WebSocket to yours, cookies included: look at Origin too.
  if (!ours(req) || !req.url.startsWith("/picture/")) return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n", () => socket.destroy())
  relay.handleUpgrade(req, socket, req.url.slice(9))
})
server.listen(Number(PORT), "127.0.0.1", () => console.log(`http://127.0.0.1:${PORT}`))
