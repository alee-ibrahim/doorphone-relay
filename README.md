# doorphone-relay

One more "monitor" for a door phone that calls by IP over SIP, in Node.js. When someone presses the bell, your program knows at once, can show the camera's live picture in a browser, and can make the other monitors stop ringing.

```
             ┌─SIP─► the monitor on your wall (rings as always)
door phone ──┤
             └─SIP─► doorphone-relay ─► your program ─► browsers
 its camera ──RTSP, only while it rings──┘
```

- **Events:** `ring`, then `end` with why: answered elsewhere, cancelled, timed out, or answered by you.
- **Live picture:** H.264 straight from the camera to a canvas over WebSocket, decoded by the browser itself (WebCodecs). No transcoding, no ffmpeg.
- **It never answers by itself.** You can have it answer and hang up, which stops the other monitors.
- **No runtime dependencies.** Nothing is recorded: pictures pass through memory and are gone with the ring.
- **A pretend door phone, camera and monitor** to build and test against without a real one.

**It does not open doors.** That is left to your own code; read [Security](#security) first.

## Install

Node.js 22.18 or later. There is no release and no npm package yet, so build it and add the file to your project:

```sh
git clone https://github.com/alee-ibrahim/doorphone-relay && cd doorphone-relay
pnpm install && pnpm build && pnpm pack
cd ../your-project && pnpm add ../doorphone-relay/doorphone-relay-0.1.0.tgz
```

Then add the address of the computer it runs on to the list of monitors (contacts) your door phone calls. The door phone must call by IP address over SIP on UDP, without a SIP server.

## Use

```js
import { createServer } from "node:http"
import { DoorphoneRelay } from "doorphone-relay"

const relay = new DoorphoneRelay({
  address: "192.0.2.20", // this computer, as the door phone calls it
  doors: [{ id: "front", address: "192.0.2.10", camera: "rtsp://192.0.2.10:554/stream" }],
})
relay.on("ring", (ring) => console.log(`${ring.door} rings`, ring.id))
relay.on("end", (ring, reason) => console.log(`${ring.door} stopped: ${reason}`))
relay.on("warning", (text) => console.warn(text))
await relay.listen()

// The picture, for the people YOU let in:
const server = createServer()
server.on("upgrade", async (req, socket) => {
  // First of all: without this, someone who hangs up at the wrong moment stops your whole program.
  socket.on("error", () => socket.destroy())
  // Your own check: the login, and the Origin header. If it fails for any reason, the answer is no.
  const allowed = await Promise.resolve(req).then(mayLook).catch(() => false)
  if (!allowed) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n", () => socket.destroy())
  relay.handleUpgrade(req, socket, req.url.slice("/picture/".length))
})
server.listen(8080)
```

In the page:

```js
import { playDoor } from "doorphone-relay/browser"

const stop = playDoor({
  canvas: document.querySelector("canvas"),
  url: `wss://${location.host}/picture/${ringId}`,
  onState: (state) => {}, // "loading", "live" or "none"
})
```

[`examples/server.mjs`](examples/server.mjs) is a whole page and server in one file, with no other packages.

### Options

| Option | Default | |
| --- | --- | --- |
| `address` | required | This computer's IPv4 address, as the door phone calls it |
| `doors` | required | `{ id, address, camera? }` for each door phone. Nobody else is heard |
| `bind` | `address` | The address to listen on, when that is another one (a container, NAT) |
| `port` | `5060` | UDP port |
| `ringSeconds` | `30` | How long the door phone rings. Set it as on the door phone: it is how a timeout is told from an answer |
| `maxRingsPerMinute` | `6` | Per door; more are ignored |
| `maxViewers` | `40` | Browsers per ring |
| `earlyCancel` | `"answered-elsewhere"` | See below |

### `DoorphoneRelay`

| | |
| --- | --- |
| `listen()` | Starts. Fails when the port is taken |
| `rings` | The rings going on now, at most one per door: `{ id, door, startedAt }` |
| `answerAndHangUp(ringId)` | Answers and hangs up at once, so the door phone stops the other monitors. Resolves to `true` once the door phone has acknowledged it |
| `handleUpgrade(req, socket, ringId)` | Sends the picture of that ring to a browser |
| `viewers(ringId)` | How many are looking |
| `close()` | Stops. The other monitors go on ringing |

### How a ring ended

| Reason | |
| --- | --- |
| `answered-elsewhere` | Another monitor answered |
| `cancelled` | The door phone took the call back |
| `timeout` | Nobody answered in time |
| `answered` | You called `answerAndHangUp()` |
| `closed` | You called `close()` |

A door phone may cancel in exactly the same way when a monitor answers, when time runs out and when the visitor gives up. The relay reads the SIP `Reason` header if there is one, and otherwise goes by the clock: at the end of `ringSeconds` it is a `timeout`, before that it is whatever `earlyCancel` says. So take `answered-elsewhere` as "most likely".

## The picture

- The camera must send **H.264 over RTSP, without a password**. It is read only from the ring until its end.
- Some door phones send each key picture as one fragmented unit with its start codes left inside, which ordinary players cannot show. The relay takes these apart. Standard packing works too.
- Browsers need **WebCodecs**, and those only have it on pages served over **HTTPS** or from localhost. Without it `onState` says `"none"`.
- A picture that stands still for two seconds becomes `"none"`, so an old picture is not taken for the door as it is now.

## Try it without a door phone

```sh
git clone https://github.com/alee-ibrahim/doorphone-relay && cd doorphone-relay
pnpm install && pnpm build
node examples/server.mjs     # open http://127.0.0.1:8080
node dist/testing/cli.js     # in a second terminal; Enter presses the bell
```

The same pretend devices for your own tests:

```js
import { SimulatedCamera, SimulatedDoorphone, SimulatedMonitor } from "doorphone-relay/testing"

const camera = await new SimulatedCamera().listen()
const monitor = await new SimulatedMonitor().listen()
const phone = await new SimulatedDoorphone({
  contacts: [{ name: "relay", host: "127.0.0.1", port: relay.port }, { name: "monitor", host: "127.0.0.1", port: monitor.port }],
}).listen()
phone.press()
```

## Security

**A ring proves nothing.** SIP over UDP has no login, and a source address can be faked by anyone on the same network. The relay only listens to the addresses you name, ignores calls it has seen before, ignores a second call while one rings, and caps the rings in a minute. That keeps out noise and simple tricks, not somebody determined.

- **Never let a ring open a door by itself.** If your program opens a door, let a person who is logged in decide, check on your server at that moment that they may, allow one opening per ring, and log who did it.
- **Do not trust the picture alone either.** The camera's stream is not encrypted or signed.
- **Keep it on a trusted network,** best one that only the door phones, the monitors and this computer share. Never open its SIP port to the internet.
- **A camera stream without a password can be watched by anyone who can reach it,** with or without this library. Limit who can with your network.
- **`handleUpgrade()` checks no one.** Check the login before you call it, and the `Origin` header too: browsers let any website open a WebSocket to yours, cookies included.
- **Keep the monitor.** It is what still rings when this computer is off.

Found a problem? See [SECURITY.md](SECURITY.md).

## Tested with

- **ZKTeco ProMA:** an earlier prototype, not this package. Direct SIP calls beside another monitor, answering and hanging up to stop that monitor, and the camera stream, whose key pictures were repaired in the same way. The prototype showed the picture over WebRTC.
- **This package:** its own tests against the pretend devices, on Node.js 22, 24 and 26 on Linux, and in Google Chrome.

**Not tested:** this package itself with a real door phone; any other door phone or firmware; several door phones at once on real devices; Safari, Firefox and phones with this package; Windows and macOS as the server.

**Not supported:** SIP servers and registration, SIP over TCP or TLS, IPv6, cameras with a password, H.265, sound or talking to the visitor, recording.

Tried it with another door phone? Please [open an issue](https://github.com/alee-ibrahim/doorphone-relay/issues) and say how it went, without real addresses or pictures.

## Not affiliated

This is an independent project. It is not affiliated with, endorsed by or supported by ZKTeco or any other manufacturer. ZKTeco and ProMA are trademarks of their owners and are named only to say what was tested. It uses open standards (SIP, SDP, RTSP, RTP, WebSocket) and what a device does on the network; it contains no manufacturer code, firmware or documentation.

## Licence

[MIT](LICENSE)
