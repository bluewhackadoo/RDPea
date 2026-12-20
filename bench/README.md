# Performance benchmark

Measures the client in three stages so a change can be judged stage by stage. Windows first.

```bash
bun run bench
```

```bash
bun run bench --live "<saved connection name>" --iterations 5 --record --save-baseline
```

| Stage | Needs a server | What it measures |
|---|---|---|
| decode | no | The bitmap decoders (parse, RLE decompress, RGBA convert) in megapixels per second, under Electron's own V8 |
| render | no | The real session window fed with generated frames: IPC + canvas throughput, and send-to-painted latency at 30 fps |
| connect, resize | yes (`--live`) | A real connection inside the real app: time to TCP, security, ready, first bitmap, first paint, settled paint; then three window resizes end to end |

## Reading the numbers

- `decode.*` uses a recording of real server traffic when one exists in `bench/recordings/`
  (made by `--record`). Without one it falls back to generated uncompressed tiles, which never
  reach the RLE decompressor, so `decode.decompress` reads 0 until a recording exists.
- `decode.megapixelsPerSecond` is the path the app takes: the codec in `native/rdpea-codec` (Rust)
  built as WebAssembly, which the session window runs (`src/codec.ts`) so that only the compressed
  update crosses IPC. `decode.js.*` and the three stage figures are the JS decoder in the main
  process, the fallback. `decode.native.*` is the same Rust built as a DLL, only to compare its
  colour-conversion kernels: portable, AVX2 intrinsics, hand-written AVX2 assembly.
- Every run checks that the WebAssembly and native decoders' output equals the JS decoder's, byte
  for byte, on the recording and on 100,000 fuzzed streams. A difference prints `REGRESSION`.
- `render.replay` pushes the recording through the app's own decoder, IPC and canvas path:
  the closest thing to a live session without a server, split into decode (both processes), IPC
  send and paint. `RDPEA_CODEC=js bun run bench` keeps decoding in the main process, for comparison.
- `render.flood` is full-desktop repaints back to back, sent as RGBA: the fallback path, and a
  measure of raw IPC cost. `render.floodScaled` is the same with the window smaller than the
  desktop (the scaled blit shown while a resize is in flight).
- `connect.*Ms` are milliseconds from the moment the connection is launched. `settledMs` is the
  last paint of the initial burst (nothing painted for 300 ms afterwards).
- `connect.displayControlMs` is when the server opened its Display Control channel. Live resize
  cannot work before that, and the resize steps wait for it.
- `resize.<window>.*Ms` are milliseconds from the window changing size. All of them include the
  600 ms the client waits for the size to settle before asking the server.
- `maxMainLagMs` is the longest main-process stall. Windows timers tick every ~16 ms, so readings
  under about 20 ms are noise.
- Paint time is renderer main-thread time for `putImageData` and the blit. GPU raster and
  presentation are not included.

The table compares against `bench/baseline.json` and marks changes over 10%. Full results go to
`bench/results/` (not committed). Decode and render repeat to within a few percent on an idle
machine.

## Live runs

- Start the VM first. The benchmark turns Hyper-V management off for its session, because
  starting or saving the VM would be measured as connect time.
- One extra warm-up connect is made and discarded: it may include a logon.
- The profile name is not written to the results. Recordings contain the remote screen, so
  `bench/recordings/` is git-ignored.
- `--screenshot` saves what the session window painted to `bench/.out/live.png`.
- A window opens and resizes itself during the run. System-shortcut capture is off for it.

## How it works

`bench/run.ts` builds the app and launches it with `RDPEA_BENCH` set. `electron/bench.ts` then
drives a session through the app's own code paths and reads two sets of always-on counters:
`RdpClient.stats` in the main process and `window.__rdpeaPerf` in the session renderer.
