# Contributing

Bug reports, notes on other door phones and small pull requests are welcome. Open an issue before a bigger change.

```sh
mise install        # Node.js and pnpm, as pinned in mise.toml
pnpm install
pnpm lint && pnpm check && pnpm build && pnpm test
pnpm test:browser   # needs Google Chrome installed
```

- One concern per pull request, with a test. Nothing in the tests may need a real device.
- No runtime dependencies.
- **Keep private things out:** no real addresses, serial numbers, names, passwords, packet captures or pictures, in code, issues or logs. Use the documentation addresses (192.0.2.0/24) and made-up names.
- Only add what you wrote or saw a device do yourself. No text, code or files from a manufacturer's manuals, firmware or apps.

The pretend camera's video in `src/testing/clip.ts` is drawn by ffmpeg:

```sh
ffmpeg -f lavfi -i "color=c=0x1f6f8b:size=320x180:rate=25" -f lavfi -i "color=c=0xf2c14e:size=40x40:rate=25" \
  -filter_complex "[0][1]overlay=x='140+120*sin(2*PI*n/25)':y=70,format=yuv420p" -frames:v 25 \
  -c:v libx264 -preset slow -tune zerolatency -profile:v main -level 1.3 -g 25 -x264-params threads=1:sliced-threads=0:scenecut=0 \
  -bsf:v filter_units=remove_types=6 -f h264 clip.h264
```

Contributions are licensed under the [MIT License](LICENSE).
