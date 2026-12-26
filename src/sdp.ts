/** What an offer has that we can take: payload types of one sound codec and of H.264. */
export function readSdp(sdp: string) {
  const out: { audio?: number; video?: number } = {}
  for (const section of sdp.split(/\r?\n(?=m=)/).slice(1)) {
    const m = /^m=(audio|video) (\d+) \S+ (.+)/.exec(section)
    if (!m || m[2] === "0") continue
    const names = new Map([...section.matchAll(/^a=rtpmap:(\d+) ([^/\s]+)/gm)].map((x) => [Number(x[1]), x[2].toUpperCase()]))
    const known: Record<number, string> = { 0: "PCMU", 8: "PCMA" }
    const wanted = m[1] === "audio" ? ["PCMU", "PCMA", "OPUS"] : ["H264"]
    const types = m[3].trim().split(/\s+/).map(Number)
    out[m[1] as "audio" | "video"] = types.find((pt) => wanted.includes(names.get(pt) ?? known[pt] ?? ""))
  }
  return out
}

/**
 * Mirrors an offer line by line, keeping one sound codec and H.264, receive only. The call is hung up at once,
 * so the ports only have to be named: nothing listens there.
 */
export function answerSdp(offer: string, ip: string, audio = 40000, video = 40002) {
  const take = readSdp(offer)
  const lines = ["v=0", `o=- ${Date.now()} 1 IN IP4 ${ip}`, "s=-", `c=IN IP4 ${ip}`, "t=0 0"]
  for (const section of offer.split(/\r?\n(?=m=)/).slice(1)) {
    const m = /^m=(\S+) \d+ (\S+) (\S+)/.exec(section)
    if (!m) continue
    const [, kind, proto, first] = m
    const pick = kind === "audio" ? take.audio : kind === "video" ? take.video : undefined
    if (pick === undefined) {
      lines.push(`m=${kind} 0 ${proto} ${first}`)
      continue
    }
    const details = new RegExp(`^a=(rtpmap|fmtp):${pick} `)
    lines.push(`m=${kind} ${kind === "audio" ? audio : video} ${proto} ${pick}`)
    lines.push(...section.split(/\r?\n/).filter((l) => details.test(l)), "a=recvonly")
  }
  return `${lines.join("\r\n")}\r\n`
}
