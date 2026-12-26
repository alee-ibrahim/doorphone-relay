/**
 * `loading` until the first picture, `live` only while pictures keep coming, `none` when there is no picture:
 * the ring is over, the camera does not answer, the picture stood still, or the browser has no WebCodecs.
 */
export type PictureState = "loading" | "live" | "none"

export type DoorPictureOptions = {
  canvas: HTMLCanvasElement
  /**
   * The WebSocket address your server passes to `handleUpgrade()`. A function is asked again for every try, for
   * example for a one-use ticket.
   */
  url: string | URL | (() => string | URL | Promise<string | URL>)
  onState?: (state: PictureState) => void
}

const PROTOCOL = "doorphone.v1"
const FIRST_MS = 6000
/** A picture that stood still must never look like the door as it is now. */
const STILL_MS = 2000
const TRIES = 6
const MAX_WAITING = 30

/** Shows the live picture of one ring on a canvas. Returns how to stop. */
export function playDoor({ canvas, url, onState }: DoorPictureOptions): () => void {
  let stopped = false
  let socket: WebSocket | undefined
  let decoder: VideoDecoder | undefined
  let codec = ""
  let needKey = true
  let tries = 0
  let state: PictureState | undefined
  let still: ReturnType<typeof setTimeout> | undefined
  let again: ReturnType<typeof setTimeout> | undefined

  const say = (next: PictureState) => {
    if (stopped || next === state) return
    state = next
    onState?.(next)
  }
  // Nothing for a while: the first picture is late, or the last one is old.
  const wait = (ms: number) => {
    clearTimeout(still)
    still = setTimeout(() => say("none"), ms)
  }
  const closeDecoder = () => {
    if (decoder && decoder.state !== "closed") decoder.close()
    decoder = undefined
    needKey = true
  }

  function show(frame: VideoFrame) {
    if (!stopped) {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth
        canvas.height = frame.displayHeight
      }
      canvas.getContext("2d")?.drawImage(frame, 0, 0)
      tries = 0
      say("live")
      wait(STILL_MS)
    }
    frame.close()
  }

  function openDecoder() {
    closeDecoder()
    const made = new VideoDecoder({ output: show, error: () => decoder === made && closeDecoder() })
    made.configure({ codec, optimizeForLatency: true })
    decoder = made
  }

  function receive(data: string | ArrayBuffer) {
    if (typeof data === "string") {
      codec = (JSON.parse(data) as { codec: string }).codec
      return openDecoder()
    }
    const view = new DataView(data)
    const key = view.getUint8(0) === 1
    if (!codec || (needKey && !key)) return
    // It gave up on something it could not read: start over at a key picture.
    if (!decoder) openDecoder()
    // A device that cannot keep up skips to the next key picture.
    if (!key && decoder!.decodeQueueSize > MAX_WAITING) {
      needKey = true
      return
    }
    needKey = false
    decoder!.decode(
      new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: Number(view.getBigUint64(1)), data: new Uint8Array(data, 9) }),
    )
  }

  async function connect() {
    try {
      const address = typeof url === "function" ? await url() : url
      if (stopped) return
      socket = new WebSocket(address, PROTOCOL)
      socket.binaryType = "arraybuffer"
      socket.onmessage = (e: MessageEvent<string | ArrayBuffer>) => {
        try {
          receive(e.data)
        } catch {
          closeDecoder()
        }
      }
      // 1000: the relay ended it because the ring is over.
      socket.onclose = (e) => {
        if (e.code !== 1000) return retry()
        clearTimeout(still)
        closeDecoder()
        say("none")
      }
    } catch {
      retry()
    }
  }

  // The connection dropped: a few more tries, a little apart.
  function retry() {
    if (stopped) return
    if (++tries > TRIES) return say("none")
    again = setTimeout(connect, 300 * tries)
  }

  if (typeof VideoDecoder === "undefined") queueMicrotask(() => say("none"))
  else {
    say("loading")
    wait(FIRST_MS)
    void connect()
  }

  return () => {
    stopped = true
    clearTimeout(still)
    clearTimeout(again)
    socket?.close()
    closeDecoder()
  }
}
