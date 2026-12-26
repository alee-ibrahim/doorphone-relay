#!/usr/bin/env node
// A pretend door phone, its camera and a pretend monitor, driven from the keyboard.
import { parseArgs } from "node:util"
import { SimulatedCamera, SimulatedDoorphone, SimulatedMonitor } from "./index.ts"

const HELP = `Usage: doorphone-sim [--relay 127.0.0.1:5060] [--address 127.0.0.1] [--camera-port 8554] [--ring-seconds 30]

  --relay         where your relay listens
  --address       this computer's address, which the pretend door phone calls from

Keys: Enter = press the bell, m = the monitor answers or hangs up, g = the visitor gives up, q = quit`

const { values } = parseArgs({
  options: {
    relay: { type: "string", default: "127.0.0.1:5060" },
    address: { type: "string", default: "127.0.0.1" },
    "camera-port": { type: "string", default: "8554" },
    "ring-seconds": { type: "string", default: "30" },
    help: { type: "boolean", short: "h" },
  },
})
if (values.help) {
  console.log(HELP)
  process.exit()
}

const [host, port = "5060"] = values.relay.split(":")
const { address } = values
const monitor = await new SimulatedMonitor(address).listen()
const camera = await new SimulatedCamera({ address, port: Number(values["camera-port"]) }).listen()
const phone = await new SimulatedDoorphone({
  address,
  ringSeconds: Number(values["ring-seconds"]),
  contacts: [{ name: "relay", host, port: Number(port) }, { name: "monitor", host: address, port: monitor.port }],
}).listen()
phone.on("log", (text) => console.log(`door phone: ${text}`))
monitor.on("log", (text) => console.log(`monitor: ${text}`))
console.log(`Pretend door phone at ${address}, camera at ${camera.url}, calling the relay at ${host}:${port}\n${HELP.split("\n").at(-1)}`)

function key(k: string) {
  if (k === "\r" || k === "\n") console.log(phone.press() ? "The bell is pressed" : "It is already ringing")
  else if (k === "m") {
    if (monitor.state === "answered") monitor.hangUp()
    else monitor.answer()
  } else if (k === "g") phone.giveUp()
  else if (k === "q" || k === "\u0003") quit()
}
function quit() {
  phone.close()
  // The last packets still have to leave.
  setTimeout(() => process.exit(), 100)
}
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.setEncoding("utf8")
process.stdin.on("data", (keys: string) => {
  for (const k of keys) key(k)
})
