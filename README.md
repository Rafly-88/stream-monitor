# Stream Monitor

A website that ingests a stream via **RTMP, RTSP, SRT, or RTP-UDP**, plays it
back in the browser (WebRTC/WHEP, low-latency), and shows **FPS** and
**latency** actually measured from that stream (not simulated).

## Architecture

```
IP camera / encoder ──(RTMP/RTSP/SRT/RTP-UDP)──▶ MediaMTX ──(WebRTC/WHEP)──▶ Browser
                                                     │
                                              server.py (API proxy, no Node needed)
```

- **MediaMTX** (`bin/mediamtx`) — the media server that accepts every ingest
  protocol and outputs to the browser via WebRTC (WHEP). Already downloaded &
  configured in `mediamtx/mediamtx.yml`. No Docker required.
- **server.py** — a static Python server (stdlib only, no Node.js) that:
  - serves the files in `public/`
  - proxies `/api/*` to the MediaMTX API (port 9997) so the browser never has
    to hit the MediaMTX API directly.
- **public/** — the dashboard: polls the list of active streams, connects via
  WHEP per stream, and computes FPS/latency straight from
  `RTCPeerConnection.getStats()`:
  - **FPS** = `framesPerSecond` from the video decoder stats (fallback: delta
    `framesDecoded` / delta time).
  - **Latency** = average *jitter buffer delay* (`jitterBufferDelay` /
    `jitterBufferEmittedCount`) — the real buffering latency experienced by
    the player, the same method `chrome://webrtc-internals` uses.
  - **Jitter** = the RFC 3550 jitter estimate reported by the decoder.
  - **RTT** = `currentRoundTripTime` from the active ICE candidate pair
    (network latency).
  - **Packet loss** = delta `packetsLost` / total packets per interval, plus
    the cumulative lost-packet count since the connection started.
  - **Resolution/codec** = the actual decoded frame size and codec
    (`frameWidth`/`frameHeight`, `codec.mimeType`).
  - **Log** panel at the bottom mirrors everything shown on each card, with a
    timestamp, so you can scroll/search the history as text.

## Running it

No Docker/Node needed — just the MediaMTX binary (already in `bin/`) and
Python 3 (already available on the system).

```bash
cd stream-monitor

# Terminal 1 — media server
./bin/mediamtx mediamtx/mediamtx.yml

# Terminal 2 — web dashboard
python3 server.py        # default port 3000, override with PORT=xxxx
```

Open **http://localhost:3000** in a browser (Chrome/Edge/Firefox — WebRTC
required).

If the camera/encoder is on another device on the LAN and you're opening the
dashboard via that LAN IP, open the dashboard using the same IP (e.g.
`http://192.168.1.10:3000`) — the WHEP URL is built automatically from
whatever hostname was used to open the page.

## Publishing a stream

Click "How to push a stream to this server" on the page for ready-made URLs.
In short (replace `<name>` freely, e.g. `cam1`; replace `<host>` with this
machine's IP):

| Protocol | URL |
|---|---|
| RTMP | `rtmp://<host>:1935/<name>` |
| RTSP | `rtsp://<host>:8554/<name>` |
| SRT | `srt://<host>:8890?streamid=publish:<name>` |
| RTP-UDP | send H.264 RTP video (payload type 96) to `<host>:9000`, the path is fixed as `rtpcam` |

Once something publishes, a new stream card appears automatically on the
dashboard (polled every 2 seconds) — no extra config needed for RTMP/RTSP/SRT
since they use `all_others` (a wildcard path) in `mediamtx/mediamtx.yml`.

### Example test push with ffmpeg (optional, for simulating without real hardware)

To test without a real camera, install `ffmpeg` (`sudo apt install ffmpeg`)
then:

```bash
# RTMP — test pattern
ffmpeg -re -f lavfi -i testsrc=size=1280x720:rate=30 \
  -c:v libx264 -preset veryfast -f flv rtmp://localhost:1935/cam1

# RTSP
ffmpeg -re -f lavfi -i testsrc=size=1280x720:rate=30 \
  -c:v libx264 -preset veryfast -f rtsp rtsp://localhost:8554/cam1

# SRT
ffmpeg -re -f lavfi -i testsrc=size=1280x720:rate=30 \
  -c:v libx264 -preset veryfast -f mpegts "srt://localhost:8890?streamid=publish:cam1"
```

For raw RTP-UDP, the `rtpSDP` on the `rtpcam` path in
`mediamtx/mediamtx.yml` assumes H.264 dynamic payload type 96 — adjust it to
match whatever encoder is actually sending (e.g. GStreamer's
`rtph264pay pt=96`).

## Pointing this at a real IP camera

Most IP cameras publish out as an RTSP **server** (not a push publisher) —
the camera waits for a client to connect and pull the stream, rather than
pushing it. For that case, add a static path in `mediamtx/mediamtx.yml` with
MediaMTX acting as the *pull client*:

```yaml
paths:
  cam1:
    source: rtsp://user:pass@192.168.1.50:554/stream1
```

That path shows up automatically on the dashboard as soon as MediaMTX
successfully connects to the camera.

## Notes

- This server is meant for **local dev/testing**. Production deployment
  needs HTTPS (WebRTC via `https://`/`wss://` outside of `localhost`), a TLS
  reverse proxy, and firewall rules for the ingest ports (1935, 8554, 8890,
  8889, 8189/udp).
- The latency shown is the *player-side jitter buffer delay*, not
  glass-to-glass end-to-end — that would require an encoder-side timestamp
  compared against render time, which is outside the scope of this project.
