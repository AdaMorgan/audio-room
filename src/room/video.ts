// Records, compresses, decompresses and shows the picture of a camera. Knows nothing about the network.
// A packet is: flags, the time of the picture in milliseconds (4 bytes), compressed picture.
const CODEC = "vp09.00.31.08";
// A direct line reacts to too many pictures at once, and the voice waits in the same line, so there the limits are strict.
const THROUGH_TOR = { fps: 15, maxRate: 800_000, growth: 1.08, fine: 300, slow: 600 }, DIRECT = { fps: 30, maxRate: 2_500_000, growth: 1.15, fine: 80, slow: 200 };
const MAX_WAITING = 150;
const MIN_RATE = 40_000, START_RATE = 110_000;
const KEY = 1, OFF = 2;

export const PICTURE_OFF = new Uint8Array([OFF]);
export const isKey = (packet: Uint8Array) => (packet[0]! & KEY) !== 0;
export const isOff = (packet: Uint8Array) => (packet[0]! & OFF) !== 0;

export type Camera = Awaited<ReturnType<typeof openCamera>>;
export type Screen = ReturnType<typeof createScreen>;

// Counts pictures and bytes over the last seconds.
function counter() {
  let seen: { at: number; bytes: number }[] = [];
  return {
    add(bytes: number) { seen.push({ at: performance.now(), bytes }); },
    read() {
      const from = performance.now() - 3000; seen = seen.filter(s => s.at > from);
      return { fps: Math.round(seen.length / 3), kbps: Math.round(seen.reduce((sum, s) => sum + s.bytes, 0) * 8 / 3000) };
    }
  };
}

// The member's own upper limits, 0 for none. The page may change them while the camera works.
export type Limits = { width: number; fps: number };

export async function openCamera(deviceId: string, large: boolean, limits: Limits, preview: HTMLVideoElement, onPacket: (packet: Uint8Array) => void, onLost: () => void) {
  if (!("VideoEncoder" in globalThis)) throw new Error("This browser cannot compress video. Use a recent Chrome, Edge or Firefox.");
  const stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: large ? 1280 : 640 }, height: { ideal: large ? 720 : 360 }, frameRate: { ideal: large ? 30 : 15 } } });
  const [track] = stream.getVideoTracks();
  track!.onended = onLost;
  preview.srcObject = stream; preview.muted = true;
  await preview.play();

  const canvas = document.createElement("canvas"), draw = canvas.getContext("2d", { alpha: false })!, sent = counter();
  const fps = () => Math.min(way.fps, limits.fps || Infinity);
  // More than this gives a small picture nothing.
  const maxRate = () => Math.min(way.maxRate, !limits.width ? Infinity : limits.width <= 320 ? 300_000 : 1_200_000);
  let way = THROUGH_TOR, rate = START_RATE, configured = 0, configuredFps = 0, resized = -Infinity, needKey = true, keyAt = 0, holdUntil = 0;
  const encoder = new VideoEncoder({
    output(chunk) {
      const packet = new Uint8Array(5 + chunk.byteLength);
      packet[0] = chunk.type === "key" ? KEY : 0;
      new DataView(packet.buffer).setUint32(1, chunk.timestamp / 1000);
      chunk.copyTo(packet.subarray(5));
      sent.add(packet.length); onPacket(packet);
    },
    error: e => { console.error(e); onLost(); }
  });
  function configure() {
    const now = performance.now();
    // Fewer pixels look better than many blurred ones when Tor is slow. The size changes rarely, each change costs a whole picture.
    if (now - resized > 5000) {
      const width = Math.min(preview.videoWidth, limits.width || Infinity, rate < 120_000 ? 320 : rate < 300_000 ? 480 : rate < 1_200_000 ? 640 : 1280);
      if (width !== canvas.width || !configured) { canvas.width = width; canvas.height = Math.round(width * preview.videoHeight / preview.videoWidth / 2) * 2; resized = now; needKey = true; configured = 0; }
    }
    if (Math.abs(rate - configured) < configured * 0.1 && configuredFps === fps()) return;
    configured = rate; configuredFps = fps();
    encoder.configure({ codec: CODEC, width: canvas.width, height: canvas.height, bitrate: rate, framerate: configuredFps, latencyMode: "realtime" });
  }
  // When the camera took the picture. The browser does not tell while the tab is hidden, then the time of sending is used.
  let takenAt = -Infinity, sentTime = 0, due = 0;
  const taken = (_: number, frame: VideoFrameCallbackMetadata) => { takenAt = frame.captureTime ?? performance.now(); preview.requestVideoFrameCallback(taken); };
  preview.requestVideoFrameCallback?.(taken);
  const timer = setInterval(() => {
    if (encoder.state === "closed" || preview.readyState < 2 || encoder.encodeQueueSize > 2) return;
    const now = performance.now(), time = Math.round(now - takenAt < 200 ? takenAt : now);
    // Counted from the moment when a picture was due, so that 10 a second also come out of a camera that gives 15.
    const period = 1000 / fps();
    if (time <= sentTime || time < due - period * 0.2) return;
    sentTime = time; due = Math.max(due, time - period) + period;
    configure();
    draw.drawImage(preview, 0, 0, canvas.width, canvas.height);
    const keyFrame = needKey || now - keyAt > 60_000;
    if (keyFrame) { needKey = false; keyAt = now; }
    const frame = new VideoFrame(canvas, { timestamp: time * 1000 });
    encoder.encode(frame, { keyFrame }); frame.close();
  }, 1000 / (large ? DIRECT : THROUGH_TOR).fps);

  return {
    // Called once a second with how much longer than usual the pictures are on their way.
    adapt(lagMs: number) { rate = Math.min(maxRate(), Math.max(MIN_RATE, rate * (lagMs > 1500 ? 0.5 : lagMs > way.slow ? 0.8 : lagMs < way.fine && performance.now() > holdUntil ? way.growth : 1))); },
    // Someone further on cannot keep up.
    slowDown() { rate = Math.max(MIN_RATE, rate * 0.7); holdUntil = performance.now() + 6000; },
    // Whether everyone who watches is connected directly.
    setDirect(direct: boolean) { if (!direct && way === DIRECT) rate = Math.min(rate, START_RATE); way = direct ? DIRECT : THROUGH_TOR; },
    wholePicture() { needKey = true; },
    stats: () => ({ width: canvas.width, height: canvas.height, ...sent.read() }),
    stop() { clearInterval(timer); track!.stop(); preview.srcObject = null; if (encoder.state !== "closed") encoder.close(); }
  };
}

// soundDelay: how long after it was recorded the voice of this member is heard here, if it is heard.
export function createScreen(canvas: HTMLCanvasElement, soundDelay: () => number | undefined, onVisible: (visible: boolean) => void) {
  const draw = canvas.getContext("2d")!, got = counter();
  let decoder: VideoDecoder | undefined, visible = false, ownDelay: number | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: { time: number; packet: Uint8Array }[] = [], newest = -1;
  const show = (on: boolean) => { if (visible !== on) onVisible(visible = on); };
  const close = () => { if (decoder && decoder.state !== "closed") decoder.close(); decoder = undefined; };
  const open = () => {
    const created = new VideoDecoder({
      output(frame) {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
        draw.drawImage(frame, 0, 0); canvas.dataset.at = String(frame.timestamp / 1000); frame.close();
        if (decoder === created) show(true);
      },
      error: e => console.error(e)
    });
    created.configure({ codec: CODEC, optimizeForLatency: true, hardwareAcceleration: "prefer-software" });
    return created;
  };
  function decode({ time, packet }: { time: number; packet: Uint8Array }) {
    const key = isKey(packet);
    // Every whole picture gets a new decoder: the old one may hang when the size changes.
    if (key) { close(); decoder = open(); }
    if (!decoder || decoder.state === "closed") return;
    decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: time * 1000, data: packet.subarray(5) as BufferSource }));
  }
  // Pictures wait here until the voice reaches the same moment. The voice never waits for the pictures: a gap in it is worse.
  function next() {
    clearTimeout(timer);
    while (waiting.length) {
      const left = waiting[0]!.time + (soundDelay() ?? ownDelay!) - performance.now();
      if (left > 5 && waiting.length < MAX_WAITING) { timer = setTimeout(next, Math.min(left, 50)); return; } // the delay may change meanwhile
      decode(waiting.shift()!);
    }
  }
  const hide = () => { clearTimeout(timer); waiting = []; ownDelay = undefined; close(); show(false); };
  return {
    play(packet: Uint8Array) {
      if (isOff(packet)) return hide();
      if (packet.length < 6) return;
      const time = new DataView(packet.buffer, packet.byteOffset).getUint32(1), late = performance.now() - time;
      if (time <= newest) return; // came the slow way after newer ones had come the fast way
      newest = time; got.add(packet.length);
      // Without a voice a picture waits only a little, because Tor delivers in bursts and the movement must stay even.
      ownDelay = ownDelay === undefined ? late + 150 : late > ownDelay ? late : ownDelay - Math.max(0, ownDelay - late - 150) * 0.01;
      waiting.push({ time, packet }); next();
    },
    hide,
    stats: () => visible ? { width: canvas.width, height: canvas.height, ...got.read() } : undefined
  };
}
