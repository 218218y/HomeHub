# Archive transport decision

The Windows companion reads the existing Camera Hub archive API. That service owns catalogue validation, the per-camera queue, and the review lease. The companion consumes camera media, validates the framed producer terminal, remuxes with a separate FFmpeg process, and feeds the HWND player through a single-consumer relay bound to 127.0.0.1. The producer and player share cancellation. A browser request cannot launch a process. The caller supplies local executables, a channel number, and an ISO time; the companion constructs the camera URL.

## Selected candidate

Use incremental Matroska, FFmpeg stream copy, HTTP loopback, and LibVLC DirectSound for the opt-in candidate. Keep the existing archive API and ordinary browser playback. A finite window gives the reader and processes their current bounds. The companion exits at its terminal or deadline, and a continuation receipt identifies an offered next window. Chaining windows and preserving both source identities across overlapping clock epochs require separate qualification.

In the same-asset HLC7 comparison, native file, seekable callback, and HTTP played to roughly 141 seconds. The anonymous callback had read all 4,199,770 bytes and reported EOF, yet its renderer had stopped advancing around 24 seconds. The demux byte counts agreed. This establishes a presentation-path difference while holding container bytes and demux selection constant. The exact clock or drain mechanism within LibVLC remains open. The player derives hardware selection from the tested LibVLC runtime. [LibVLC callback and EOF contract](https://videolan.videolan.me/vlc-3.0/group__libvlc__media.html) · [Matroska streaming specification](https://www.rfc-editor.org/rfc/rfc9559.html)

MPEG-TS with copied video and AAC audio is an explicit comparison path. Buffered input is limited to 64 MiB and provides backward seeks inside bytes already received. Neither comparison is needed to use the default local companion. FFmpeg is supplied separately and verified against the selected executable digest. CI compiles the C++ host and checks the stream parser and loopback contract. Running without the companion requires no configuration changes.

## Qualification

Qualify wall-clock arrival from real hardware, presentation at catalogue borders, audio sample accounting and acoustic synchronization, valid seek and reopen across epochs, and lifecycle behavior before enabling the companion from the standard interface. Record the model, firmware, lens, transport, renderer version, test commit and payload hashes. The Go replay now classifies paired HEVC steps in either arrival order within an explicit lookahead bound. It reports sample losses, overlap depth, and shifts. Offline evidence does not retrofit clock reconstruction into the running Camera Hub session.
