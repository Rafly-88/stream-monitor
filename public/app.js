// Stream Monitor — polls MediaMTX paths, plays back via WHEP (WebRTC), and
// measures FPS + latency directly from RTCPeerConnection.getStats().

const WEBRTC_PORT = 8889;
const POLL_MS = 2000;
const STATS_MS = 1000;
const SPARK_POINTS = 60;

const grid = document.getElementById("streamGrid");
const emptyState = document.getElementById("emptyState");
const cardTemplate = document.getElementById("cardTemplate");
const logOutput = document.getElementById("logOutput");
const logClearBtn = document.getElementById("logClear");

const MAX_LOG_LINES = 1000;

function appendLog(message) {
  const time = new Date().toLocaleTimeString("en-US", { hour12: false });
  const line = document.createElement("div");
  line.className = "log-line";
  line.textContent = `[${time}] ${message}`;
  logOutput.appendChild(line);
  while (logOutput.childElementCount > MAX_LOG_LINES) {
    logOutput.removeChild(logOutput.firstElementChild);
  }
  logOutput.scrollTop = logOutput.scrollHeight;
}

logClearBtn.addEventListener("click", () => {
  logOutput.innerHTML = "";
});

/** @type {Map<string, StreamCard>} */
const cards = new Map();

function whepUrl(name) {
  return `${location.protocol}//${location.hostname}:${WEBRTC_PORT}/${name}/whep`;
}

class StreamCard {
  constructor(name) {
    this.name = name;
    this.el = cardTemplate.content.firstElementChild.cloneNode(true);
    this.video = this.el.querySelector('[data-role="video"]');
    this.overlay = this.el.querySelector('[data-role="overlay"]');
    this.dot = this.el.querySelector('[data-role="dot"]');
    this.statusLabel = this.el.querySelector('[data-role="statusLabel"]');
    this.el.querySelector('[data-role="name"]').textContent = name;
    this.fpsValueEl = this.el.querySelector('[data-role="fpsValue"]');
    this.latValueEl = this.el.querySelector('[data-role="latValue"]');
    this.jitterValueEl = this.el.querySelector('[data-role="jitterValue"]');
    this.resValueEl = this.el.querySelector('[data-role="resValue"]');
    this.codecValueEl = this.el.querySelector('[data-role="codecValue"]');
    this.rttValueEl = this.el.querySelector('[data-role="rttValue"]');
    this.lossValueEl = this.el.querySelector('[data-role="lossValue"]');
    this.lossTotalEl = this.el.querySelector('[data-role="lossTotal"]');
    this.fpsSpark = new Sparkline(this.el.querySelector('[data-role="fpsSpark"]'), getVar("--series-fps"));
    this.latSpark = new Sparkline(this.el.querySelector('[data-role="latSpark"]'), getVar("--series-lat"));
    this.jitterSpark = new Sparkline(this.el.querySelector('[data-role="jitterSpark"]'), getVar("--series-jitter"));

    this.pc = null;
    this.statsTimer = null;
    this.prevStats = null;
    this.connected = false;

    grid.appendChild(this.el);
  }

  setStatus(state, label) {
    const changed = this.dot.dataset.state !== state || this.statusLabel.textContent !== label;
    this.dot.dataset.state = state;
    this.statusLabel.textContent = label;
    if (changed) appendLog(`[${this.name}] status -> ${label}`);
  }

  showOverlay(text) {
    this.overlay.hidden = false;
    this.overlay.textContent = text;
  }
  hideOverlay() {
    this.overlay.hidden = true;
  }

  async connect() {
    if (this.connected || this.pc) return;
    this.connected = true;
    this.setStatus("warning", "Connecting…");
    this.showOverlay("Connecting (WebRTC)…");

    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });

    pc.ontrack = (ev) => {
      if (this.video.srcObject !== ev.streams[0]) {
        this.video.srcObject = ev.streams[0];
        this.hideOverlay();
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        this.setStatus("good", "Live");
      } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        this.setStatus("critical", "Disconnected");
        this.showOverlay("WebRTC connection failed / disconnected");
        this.teardown();
      } else if (pc.connectionState === "disconnected") {
        this.setStatus("serious", "Unstable");
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitIceGatheringComplete(pc);

      const resp = await fetch(whepUrl(this.name), {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: pc.localDescription.sdp,
      });
      if (!resp.ok) throw new Error(`WHEP HTTP ${resp.status}`);
      const answerSdp = await resp.text();
      await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

      this.statsTimer = setInterval(() => this.pollStats(), STATS_MS);
    } catch (err) {
      console.error(`[${this.name}] WHEP connect failed`, err);
      this.setStatus("critical", "Connection failed");
      this.showOverlay("WebRTC connection failed — check console");
      this.teardown();
    }
  }

  async pollStats() {
    if (!this.pc) return;
    const report = await this.pc.getStats();
    let inboundVideo = null;
    let candidatePair = null;
    for (const stat of report.values()) {
      if (stat.type === "inbound-rtp" && stat.kind === "video") inboundVideo = stat;
      if (stat.type === "candidate-pair" && stat.state === "succeeded") candidatePair = stat;
    }
    if (!inboundVideo) return;

    const now = performance.now();
    const prev = this.prevStats;
    this.prevStats = { t: now, s: inboundVideo };

    // FPS: use the browser-reported field if available, otherwise fall back
    // to delta framesDecoded / delta time.
    let fps = null;
    if (typeof inboundVideo.framesPerSecond === "number") {
      fps = inboundVideo.framesPerSecond;
    } else if (prev && inboundVideo.framesDecoded != null) {
      const dt = (now - prev.t) / 1000;
      const df = inboundVideo.framesDecoded - (prev.s.framesDecoded ?? 0);
      if (dt > 0) fps = df / dt;
    }
    if (fps != null) {
      this.fpsValueEl.textContent = `${fps.toFixed(1)} fps`;
      this.fpsSpark.push(fps);
    }

    // Resolution & codec of the video actually received/decoded
    const width = inboundVideo.frameWidth ?? this.video.videoWidth;
    const height = inboundVideo.frameHeight ?? this.video.videoHeight;
    if (width && height) {
      this.resValueEl.textContent = `${width}×${height}`;
    }
    if (inboundVideo.codecId) {
      const codec = report.get(inboundVideo.codecId);
      if (codec?.mimeType) {
        this.codecValueEl.textContent = codec.mimeType.replace("video/", "");
      }
    }

    // Latency (proxy): average jitter buffer delay per frame over this interval
    let latencyMs = null;
    if (
      prev &&
      inboundVideo.jitterBufferDelay != null &&
      inboundVideo.jitterBufferEmittedCount != null
    ) {
      const dDelay = inboundVideo.jitterBufferDelay - (prev.s.jitterBufferDelay ?? 0);
      const dCount = inboundVideo.jitterBufferEmittedCount - (prev.s.jitterBufferEmittedCount ?? 0);
      if (dCount > 0) latencyMs = (dDelay / dCount) * 1000;
    }
    if (latencyMs != null) {
      this.latValueEl.textContent = `${latencyMs.toFixed(0)} ms`;
      this.latSpark.push(latencyMs);
    }

    if (candidatePair && typeof candidatePair.currentRoundTripTime === "number") {
      this.rttValueEl.textContent = `${(candidatePair.currentRoundTripTime * 1000).toFixed(0)} ms`;
    }

    // Jitter: RFC 3550 estimate straight from the decoder statistics (seconds)
    if (typeof inboundVideo.jitter === "number") {
      const jitterMs = inboundVideo.jitter * 1000;
      this.jitterValueEl.textContent = `${jitterMs.toFixed(1)} ms`;
      this.jitterSpark.push(jitterMs);
    }

    // Packet loss: show the interval percentage (2-decimal precision, so small
    // loss doesn't round down to "0%") plus the total packets lost since this
    // connection was established, so it stays visible even if the most recent
    // window happened to have zero loss.
    if (inboundVideo.packetsLost != null) {
      const totalLost = inboundVideo.packetsLost;
      let lossPct = 0;
      if (prev && inboundVideo.packetsReceived != null) {
        const dLost = totalLost - (prev.s.packetsLost ?? 0);
        const dRecv = inboundVideo.packetsReceived - (prev.s.packetsReceived ?? 0);
        const total = dLost + dRecv;
        lossPct = total > 0 ? (dLost / total) * 100 : 0;
      }
      this.lossValueEl.textContent = `${lossPct.toFixed(2)}%`;
      this.lossTotalEl.textContent = `${totalLost} lost (total)`;
      if (lossPct > 5) this.setStatus("serious", "High packet loss");
    }

    // Log exactly what's shown on the card, so the log matches the display 1:1
    appendLog(
      `[${this.name}] fps=${this.fpsValueEl.textContent} latency=${this.latValueEl.textContent} ` +
      `jitter=${this.jitterValueEl.textContent} rtt=${this.rttValueEl.textContent} ` +
      `loss=${this.lossValueEl.textContent} (${this.lossTotalEl.textContent}) ` +
      `res=${this.resValueEl.textContent} codec=${this.codecValueEl.textContent || "-"}`
    );
  }

  teardown() {
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    this.video.srcObject = null;
    this.connected = false;
    this.prevStats = null;
  }

  markWaiting() {
    this.teardown();
    this.setStatus("muted", "Waiting for publisher");
    this.showOverlay("Waiting for publisher…");
    this.fpsValueEl.textContent = "–";
    this.latValueEl.textContent = "–";
    this.jitterValueEl.textContent = "–";
    this.resValueEl.textContent = "–";
    this.codecValueEl.textContent = "";
    this.rttValueEl.textContent = "–";
    this.lossValueEl.textContent = "–";
    this.lossTotalEl.textContent = "";
    this.fpsSpark.reset();
    this.latSpark.reset();
    this.jitterSpark.reset();
  }

  destroy() {
    this.teardown();
    this.el.remove();
  }
}

class Sparkline {
  constructor(canvas, color) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.color = color;
    this.values = [];
  }
  push(v) {
    this.values.push(v);
    if (this.values.length > SPARK_POINTS) this.values.shift();
    this.draw();
  }
  reset() {
    this.values = [];
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
  draw() {
    const { ctx, canvas, values, color } = this;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (values.length < 2) return;
    const max = Math.max(...values, 1);
    const min = Math.min(...values, 0);
    const range = Math.max(max - min, 1e-6);
    const stepX = canvas.width / (SPARK_POINTS - 1);
    const offset = SPARK_POINTS - values.length;

    ctx.beginPath();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    values.forEach((v, i) => {
      const x = (offset + i) * stepX;
      const y = canvas.height - 4 - ((v - min) / range) * (canvas.height - 8);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
}

function getVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function waitIceGatheringComplete(pc) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (pc.iceGatheringState === "complete") {
        pc.removeEventListener("icegatheringstatechange", check);
        resolve();
      }
    };
    pc.addEventListener("icegatheringstatechange", check);
    setTimeout(resolve, 2000); // safety cap in case gathering never reaches "complete"
  });
}

async function pollPaths() {
  let data;
  try {
    const resp = await fetch("/api/paths/list");
    data = await resp.json();
  } catch (err) {
    console.error("Failed to fetch path list from MediaMTX", err);
    return;
  }

  const items = data.items || [];
  const seen = new Set();

  for (const item of items) {
    seen.add(item.name);
    let card = cards.get(item.name);
    if (!card) {
      card = new StreamCard(item.name);
      cards.set(item.name, card);
      appendLog(`[${item.name}] path detected`);
    }
    if (item.ready) {
      card.connect();
    } else {
      card.markWaiting();
    }
  }

  for (const [name, card] of cards) {
    if (!seen.has(name)) {
      card.destroy();
      cards.delete(name);
      appendLog(`[${name}] path removed from list`);
    }
  }

  emptyState.hidden = cards.size > 0;
}

function setupIngestPanel() {
  const host = location.hostname;
  document.getElementById("urlRtmp").textContent = `rtmp://${host}:1935/<name>`;
  document.getElementById("urlRtsp").textContent = `rtsp://${host}:8554/<name>`;
  document.getElementById("urlSrt").textContent = `srt://${host}:8890?streamid=publish:<name>`;
  document.getElementById("urlRtp").textContent = `udp video RTP -> ${host}:9000 (path: rtpcam)`;

  const toggle = document.getElementById("ingestToggle");
  const body = document.getElementById("ingestBody");
  toggle.addEventListener("click", () => {
    const expanded = toggle.getAttribute("aria-expanded") === "true";
    toggle.setAttribute("aria-expanded", String(!expanded));
    body.hidden = expanded;
  });
}

setupIngestPanel();
pollPaths();
setInterval(pollPaths, POLL_MS);
