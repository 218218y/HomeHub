# HomeHub Archive Player Lab

This optional Windows x64 tool opens an archive replay or a synthetic media file in a local Win32 window. It uses the installed VideoLAN LibVLC 3.0.24 renderer and does not contact a camera or expose a listening socket. Use Space to pause, Left and Right to seek in files, M to mute, F11 to toggle fullscreen, and Esc to close.

Build with Visual Studio x64 C++ Build Tools. Download the official source archive from VideoLAN and pass it to the build script. The script pins the SHA-256 of the archive, uses its public headers, and verifies the installed VideoLAN signatures. CI uses `-CompileOnly` and therefore needs the headers and compiler alone. No third-party binaries are bundled. [VideoLAN 3.0.24 files](https://downloads.videolan.org/videolan/vlc/3.0.24/) · [LibVLC license and SDK](https://www.videolan.org/vlc/libvlc.html)

```powershell
./windows/archive-player/Build.ps1 -SourceArchive ./vlc-3.0.24.tar.xz -OutputDirectory ./artifacts/archive-player
$player = './artifacts/archive-player/ArchivePlayerHost.exe'
$fixture = './tests/fixtures/archive-av-blue.mp4'
& $player $fixture
node ./windows/archive-player/measure.mjs --host $player --media $fixture --output ./artifacts/file-auto.json --probe-ms 8000
node ./windows/archive-player/measure.mjs --host $player --media $fixture --output ./artifacts/file-sw.json --probe-ms 8000 --software
node ./windows/archive-player/measure.mjs --host $player --media $fixture --output ./artifacts/file-directsound.json --probe-ms 8000 --directsound
node ./windows/archive-player/measure.mjs --host $player --media $fixture --output ./artifacts/stream.json --probe-ms 8000 --stream-bytes-per-second 4096
node ./windows/archive-player/measure.mjs --host $player --media $fixture --output ./artifacts/stream-cancel.json --probe-ms 800 --stream-bytes-per-second 4096 --feed-delay-ms 4000
```

Use a longer synthetic file for repeated seek attempts. For example, run the file probe with `--cycles 100 --probe-ms 1600 --stress --directsound`. The stress schedule repeats with a fixed seed. It closes during loading on some cycles and issues seeks after the file reports that it is seekable on the others. Inspect the reported seek counts and exit code before counting successful exercise. The measurement harness kills only its own child on timeout and records the timeout as a failure. File probes need a Windows desktop with audio and video devices for meaningful results.

The progressive probe paces the same fMP4 or Matroska bytes through anonymous stdin, with backpressure and cancellation. Each stream can be opened once and is nonseekable. The playback thread cancels the pipe read before stopping LibVLC. The UI thread continues pumping messages and destroys the HWND after the player, media, and LibVLC instance have finished releasing. [LibVLC callback lifetime](https://videolan.videolan.me/vlc-3.0/group__libvlc__media.html) · [LibVLC HWND contract](https://videolan.videolan.me/vlc-3.0/group__libvlc__media__player.html)

The Matroska pipe uses LibVLC's avformat demuxer. LibVLC 3.0.24's native Matroska demuxer rejected the nonseekable test stream. Use a streamable Matroska file when testing the pipe. File mode can use the ordinary Matroska container.

The JSON includes the identical-input check, video output and audio counters reported by LibVLC, and elapsed time since the final observed picture. A D3D11VA flag means the decoder reported selecting D3D11VA. Software mode applies the decoder restriction to the media and rejects a run if hardware decode is still reported. The audio-output selector allows independent comparison of MMDevice and DirectSound. Picture poll gaps describe updates to the LibVLC statistics snapshot, normally refreshed on a roughly 250 ms schedule by the input thread. The host polls every 10 ms and reads a final snapshot after the player is released. Neither view timestamps individual pictures. The player clock has no source UTC attribution. An ordinary successful probe confirms normal exit and observed video output. Physical A/V sync, physical presentation timestamps, live-reader continuity, frame mapping, and scan speed require separate qualification.

For real camera data, use the private capture and offline replay instructions. Compare `source.mp4` and `g711.mp4` to isolate G.711 and FLAC on the same sample timeline. The latter keeps PCMA or PCMU as received by the replay muxer. Both apply the same overlap policy and retain source gaps. Copy the JSON reports only, and keep the capture and all media outputs within the temporary protected directory. [Archive replay](../../apps/camera/ARCHIVE-PLAYBACK.md)

## Open a camera recording in the local player

At launch the host checks the Windows trust result and VideoLAN publisher for both LibVLC DLLs before loading them. It requires the installed x64 3.0.24 runtime and its plugin directory under Program Files. [WinVerifyTrust](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/nf-wintrust-winverifytrust)


The opt-in Windows companion takes a channel number and an ISO timestamp from an older recording. It uses the local Camera Hub archive API and holds one review session for the selected camera. FFmpeg remuxes the incoming stream as it arrives. The default candidate uses Matroska over a short-lived IPv4 loopback relay and DirectSound. Use a verified FFmpeg executable and the known SHA-256 from its trusted distribution.

```powershell
node ./windows/archive-player/play-recording.mjs --host $player --ffmpeg $ffmpeg --ffmpeg-sha256 $ffmpegSha256 --channel 1 --at '2026-11-24T10:12:30+02:00'
```

Pass `--port` for an isolated Camera Hub instance, `--output` for a new local JSON file, or `--budget-ms` for at most 315 seconds of playback. Close other archive viewers for the same camera before launch. The companion plays a bounded catalogue window and closes its review session when the native window closes. It records whether a successor was offered. Automatic handoff requires validated source A/V and rendered tail identity. Current LibVLC polling cannot establish rendered identity, so an offered successor stays paused at the window boundary. The companion supports pause and mute. Changing the archive time requires opening another timestamp.

An isolated HLC7 qualification run can request up to 660 seconds of old, adjacent recordings at 1×. This trial requires the HLC7 primary lens, negotiated CS2/TCP, and a timestamp at a catalogue boundary. In the isolated service, set `CAMERA_ARCHIVE_SOURCE_CLOCK=1`, `CAMERA_ARCHIVE_HLC7_NATIVE_WINDOW=1`, and `CAMERA_ARCHIVE_LONG_NATIVE_TOKEN` to a newly generated 32-byte secret encoded as lowercase hex. The companion requires the same secret in `HOMEHUB_ARCHIVE_LONG_NATIVE_TOKEN` and `--long-window --budget-ms 690000`. Supply the token through the environment, and remove it after qualification. The old recording and the finite camera open remain required.

`measure.mjs` accepts `--transport file|callback-file|pipe|buffered-pipe|http|http-fixed` and `--demux avformat|mkv`. Set `--min-media-ms` and `--min-pictures` from the fixture before comparing. The final result distinguishes producer EOF, write completion, callback EOF and byte coverage, and player termination. The renderer's clock at the last picture poll is an estimate of presentation progress. Saved-file mode and the companion do not measure physical audio sync or identify every displayed frame.

`play-recording.mjs` emits a version 3 report with one record per generation. It records the transport terminal, source video, muxed audio status, remux delivery, renderer tail evidence and qualification independently. Add `--require-complete` to require technical completion. Add `--qualify` to return a nonzero code when continuous A/V qualification lacks evidence. LibVLC demux bytes and picture counters are diagnostic. Remux errors are counted by category without logging private stderr text.

A local native smoke advertises three six-second windows and checks that the player stops after the first when the receipt lacks A/V evidence. Supply a small fragmented MP4 fixture and optionally the single-file LibVLC reference JSON for the same decoded input. The picture counter is checked separately from physical frame identity. Run it on an interactive Windows desktop with the verified VLC runtime.

```powershell
node ./windows/archive-player/native-continuation-smoke.mjs $player $ffmpeg $fragmentedFixture ./artifacts/native-continuation.json $fileProbeReport
```

[Transport decision and remaining gates](./transport-decision.md)

## Open from Camera Hub on Windows

Download the optional `homehub-archive-player-<commit>` artifact from the Windows quality run for your checkout. Extract the artifact to a directory you control. Install VideoLAN VLC 3.0.24 x64 from the official source and provide a verified FFmpeg executable and its SHA-256. The artifact includes the player host, scripts and hash manifest.

```powershell
node ./start-companion.mjs --ffmpeg $ffmpeg --ffmpeg-sha256 $ffmpegSha256
```

Keep the companion window open and copy its temporary pairing code. Open Camera Hub directly at `http://127.0.0.1:38737/cameras/`. Select an eligible HLC7 primary-lens recording at least 15 minutes old in either recordings screen, expand the experimental VLC option, paste the code and open it. The return button stops that native session and reopens the selected time in the browser. After a source error with a usable absolute source receipt, a separate button can open the browser near the source's last reported time. The browser looks up that time in the catalogue again. Closing the companion also cancels playback. The optional route currently supports only 1×.

For an already provisioned isolated Camera Hub, assign it an explicit `CAMERA_HUB_PORT` and set `CAMERA_ARCHIVE_BROKER_PORT` to a distinct unused port. Launch the companion with the same two ports using `--camera-port <camera-port> --broker-port <broker-port>`. The direct Camera Hub page receives the broker endpoint from its runtime configuration, and the broker accepts the exact Camera Hub origin and the temporary pairing code. The regular defaults remain 38737 and 40945. Choose two ports outside those defaults for isolation. Camera Mock in `Dev.cmd` leaves the native player option disabled.

On an isolated Camera Hub service, `CAMERA_ARCHIVE_HLC7_EPOCHS=1` additionally enables the paired-reset trial when the existing source clock, native window and media validation flags are enabled. It applies only to companion playback. Its finite reader reports an explicit mapping between absolute source and presentation coordinates and stops on an unconfirmed backstep. The repository's synthetic native smoke accepts `--qualify`. A technically successful run returns exit code 2 while independent frame identity and A/V evidence are missing.

The 1× companion receipt reports the union of source intervals, presentation duration, repeated source time and interior gaps separately. An unconfirmed boundary or invalid coverage prevents automatic continuation. This receipt describes intervals emitted by the muxer. Renderer qualification measures presentation separately.

Source assessment version 3 cross-checks source packet routing, written mux packets and the sum of actual MP4 sample durations. Staged packets can later appear as mux input. The verified count includes each packet once. The native lab allows at most 80 ms of aggregate unexplained interior audio gaps when offering the next window. Diagnostic receipts without enough routing or sample duration evidence can still report a technically ended window. They leave audio verification unknown. Runtime continuation still requires independent evidence about the displayed tail.

### Bounded 4× scan trial

Use an isolated Camera Hub with `CAMERA_ARCHIVE_HLC7_SCAN_FOUR=1` and a fresh, private 64-character lowercase hex value in `CAMERA_ARCHIVE_LONG_NATIVE_TOKEN`. Give the interactive test process the same value through `HOMEHUB_ARCHIVE_LONG_NATIVE_TOKEN`. The scan requires the primary lens of an HLC7 on CS2/TCP and an exact older catalogue start with at least three adjacent clips. Close any other archive reader first.

```powershell
node ./play-recording.mjs --camera $layoutId --at $catalogueStartIso --port $isolatedPort --scan-four --budget-ms 87000 --host $player --ffmpeg $ffmpeg --ffmpeg-sha256 $ffmpegSha256 --output $metricsPath
```

Scan playback is muted and retains the camera's cadence within each group of pictures. The receipt records each sampled clip and the skipped source duration. Use a fresh output path for each run. Keep the token out of arguments, logs and reports. Stop the isolated service and clear both environment variables after testing.
