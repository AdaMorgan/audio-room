// Records, compresses, decompresses and shows the picture of a camera or of a screen. Knows nothing about the network.
// A packet is: flags, the time of the picture in milliseconds (4 bytes), compressed picture.
// AV1 looks better than VP9 at the same rate, so it gets a smaller one. VP9 is for browsers without AV1 and for slow computers.
// Level 4.0 of both is enough for cameras, level 5.1 for a screen of 3840×2160.
const AV1 = "av01.0.08M.08", VP9 = "vp09.00.40.08", SCREEN_AV1 = "av01.0.13M.08", SCREEN_VP9 = "vp09.00.51.08", AV1_SHARE = 0.7;
// A direct line reacts to too many pictures at once, and the voice waits in the same line, so there the limits are strict.
const THROUGH_TOR = { fps: 15, maxRate: 800_000, growth: 1.08, fine: 300, slow: 600 }, DIRECT = { fps: 30, maxRate: 2_500_000, growth: 1.15, fine: 80, slow: 200 };
// Text on a screen needs many pixels and few pictures a second. A whole picture of a page of text is large (at 110 kbit/s about
// 80 KB, at 1200 kbit/s 210 KB) and holds up the voice in Tor, so there the rate is low and the size never changes.
// The member may ask for more than that, and then gets a higher rate too.
const SCREEN_THROUGH_TOR = { ...THROUGH_TOR, fps: 5, maxRate: 250_000 }, SCREEN_DIRECT = { ...DIRECT, maxRate: 4_000_000 }, CHOSEN_RATE = { tor: 800_000, direct: 8_000_000 };
const STILL_MS = 200; // a screen on which nothing moves is still sent so often, because every time it gets sharper
const MAX_PACKET = 2_000_000; // a link breaks on a frame of more than 2 MB
const MAX_WAITING = 150;
const MIN_RATE = 40_000, START_RATE = 110_000;
const KEY = 1, OFF = 2, IN_AV1 = 4; // the last one is set on whole pictures, the ones after it are in the same codec
const TOO_LATE = { camera: 45, screen: 120 }; // so many moments without a free encoder mean that this computer is too slow for AV1

// Whether this browser can show AV1. A member who cannot gets VP9, and so does everyone else in the room.
export const readsAv1 = async () => { try { return !!(await VideoDecoder.isConfigSupported({ codec: AV1 })).supported; } catch { return false; } };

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

// What the member has chosen, 0 for "decide yourself". For a camera these are upper limits, for a screen exactly this is sent, also
// through Tor. The page may change them while the camera works.
export type Limits = { width: number; fps: number };

// The source is the id of a camera, "" for the default one, or a screen that the member has already chosen.
export async function openCamera(source: string | MediaStream, large: boolean, limits: Limits, preview: HTMLVideoElement, onPacket: (packet: Uint8Array) => void, onLost: () => void) {
  if (!("VideoEncoder" in globalThis)) throw new Error("This browser cannot compress video. Use a recent Chrome, Edge or Firefox.");
  const ofScreen = typeof source !== "string", viaTor = ofScreen ? SCREEN_THROUGH_TOR : THROUGH_TOR, direct = ofScreen ? SCREEN_DIRECT : DIRECT;
  const av1 = ofScreen ? SCREEN_AV1 : AV1, vp9 = ofScreen ? SCREEN_VP9 : VP9;
  const stream = ofScreen ? source : await navigator.mediaDevices.getUserMedia({ video: { deviceId: source ? { exact: source } : undefined, width: { ideal: large ? 1280 : 640 }, height: { ideal: large ? 720 : 360 }, frameRate: { ideal: large ? 30 : 15 } } });
  const [track] = stream.getVideoTracks();
  track!.onended = onLost;
  preview.srcObject = stream; preview.muted = true;
  const playing = preview.play();
  // The browser may already show the chosen window instead of this tab, and then the preview starts only later.
  if (ofScreen) playing.catch(() => {}); else await playing;

  const canvas = document.createElement("canvas"), draw = canvas.getContext("2d", { alpha: false })!, sent = counter();
  const fps = () => ofScreen ? limits.fps || way.fps : Math.min(way.fps, limits.fps || Infinity);
  // More than this gives a small picture nothing.
  const maxRate = () => ofScreen ? (limits.width || limits.fps ? CHOSEN_RATE[way === direct ? "direct" : "tor"] : way.maxRate) : Math.min(way.maxRate, !limits.width ? Infinity : limits.width <= 320 ? 300_000 : 1_200_000);
  let way = viaTor, rate = START_RATE, configured = 0, configuredFps = 0, resized = -Infinity, needKey = true, skipping = false, keyAt = 0, holdUntil = 0;
  // On a busy computer the encoder that the browser chooses sometimes fails with "Encoder initialization error", most often with a
  // screen. The one in software did not, so a screen starts with it, and a camera goes over to it after such an error.
  let inSoftware = ofScreen;
  // Who watches may not know AV1, this browser may not write it, or it may be too slow here.
  let wantsAv1 = false, writesAv1 = false, late = 0, configuredCodec = "", sentCodec = "";
  try { writesAv1 = !!(await VideoEncoder.isConfigSupported({ codec: av1, width: 1280, height: 720, bitrate: 1_000_000, framerate: 30, latencyMode: "realtime" })).supported; } catch { /* then VP9 */ }
  const giveUpAv1 = () => { writesAv1 = false; if (encoder.state !== "closed") encoder.close(); encoder = createEncoder(); configured = 0; needKey = true; };
  const createEncoder = () => new VideoEncoder({
    output(chunk, about) {
      sentCodec = about?.decoderConfig?.codec ?? sentCodec;
      if (chunk.byteLength > MAX_PACKET) { rate = Math.max(MIN_RATE, rate / 2); resized = -Infinity; needKey = skipping = true; return; }
      if (skipping && chunk.type !== "key") return; // it builds on the one that was too large
      skipping = false;
      const packet = new Uint8Array(5 + chunk.byteLength);
      packet[0] = chunk.type === "key" ? KEY | (sentCodec.startsWith("av01") ? IN_AV1 : 0) : 0;
      new DataView(packet.buffer).setUint32(1, chunk.timestamp / 1000);
      chunk.copyTo(packet.subarray(5));
      sent.add(packet.length); onPacket(packet);
    },
    error: e => { console.error(e); if (configuredCodec === av1) return giveUpAv1(); if (inSoftware) return onLost(); inSoftware = needKey = true; configured = 0; encoder = createEncoder(); }
  });
  let encoder = createEncoder();
  function sizeOf(wide: number, high: number) {
    if (!ofScreen) { const width = Math.min(wide, limits.width || Infinity, rate < 120_000 ? 320 : rate < 300_000 ? 480 : rate < 1_200_000 ? 640 : 1280); return [width, Math.round(width * high / wide / 2) * 2] as const; }
    // A window may be narrow and tall, so both sides must fit.
    const box = limits.width || (rate < 1_200_000 ? 1280 : 1920), scale = Math.min(1, box / wide, box * 9 / 16 / high), even = (side: number) => Math.max(2, Math.round(side * scale / 2) * 2);
    return [even(wide), even(high)] as const;
  }
  function configure(wide: number, high: number) {
    const now = performance.now();
    // Fewer pixels look better than many blurred ones when Tor is slow. The size changes rarely, each change costs a whole picture.
    if (now - resized > 5000) {
      const [width, height] = sizeOf(wide, high);
      if (width !== canvas.width || height !== canvas.height || !configured) { canvas.width = width; canvas.height = height; resized = now; needKey = true; configured = 0; }
    }
    const codec = writesAv1 && wantsAv1 ? av1 : vp9;
    if (Math.abs(rate - configured) < configured * 0.1 && configuredFps === fps() && codec === configuredCodec) return;
    if (codec !== configuredCodec) needKey = true;
    configured = rate; configuredFps = fps(); configuredCodec = codec;
    encoder.configure({ codec, width: canvas.width, height: canvas.height, bitrate: codec === av1 ? rate * AV1_SHARE : rate, framerate: configuredFps, latencyMode: "realtime", hardwareAcceleration: inSoftware ? "prefer-software" : "no-preference" });
  }
  // When the camera took the picture. The browser does not tell while the tab is hidden, then the time of sending is used.
  let takenAt = -Infinity, sentTime = 0, due = 0;
  const taken = (_: number, frame: VideoFrameCallbackMetadata) => { takenAt = frame.captureTime ?? performance.now(); preview.requestVideoFrameCallback(taken); };
  const Processor = (globalThis as any).MediaStreamTrackProcessor, fromTrack = ofScreen && !!Processor;
  if (!fromTrack) preview.requestVideoFrameCallback?.(taken);
  let latest: VideoFrame | undefined; // of a screen, and of a camera only while the tab is hidden
  const tick = () => {
    if (encoder.state === "closed" || !latest && preview.readyState < 2) return;
    if (encoder.encodeQueueSize > 2) { if (configuredCodec === av1 && ++late > TOO_LATE[ofScreen ? "screen" : "camera"]) giveUpAv1(); return; }
    late = Math.max(0, late - 1);
    const now = performance.now(), still = now - takenAt >= 200, time = Math.round(still ? now : takenAt);
    if (ofScreen && still && !needKey && now - sentTime < STILL_MS) return;
    // Counted from the moment when a picture was due, so that 10 a second also come out of a camera that gives 15.
    const period = 1000 / fps();
    if (time <= sentTime || time < due - period * 0.2) return;
    sentTime = time; due = Math.max(due, time - period) + period;
    configure(latest?.displayWidth ?? preview.videoWidth, latest?.displayHeight ?? preview.videoHeight);
    // A picture that already has the right size goes straight to the encoder: the way through the canvas is slow for large ones.
    const asItIs = latest?.displayWidth === canvas.width && latest.displayHeight === canvas.height;
    if (!asItIs) {
      if (ofScreen) draw.imageSmoothingQuality = "high"; // a new size resets it
      draw.drawImage(latest ?? preview, 0, 0, canvas.width, canvas.height);
    }
    const keyFrame = needKey || now - keyAt > 60_000;
    if (keyFrame) { needKey = false; keyAt = now; }
    const frame = new VideoFrame(asItIs ? latest! : canvas, { timestamp: time * 1000 });
    encoder.encode(frame, { keyFrame }); frame.close();
  };
  const timer = setInterval(tick, 1000 / (ofScreen ? 60 : (large ? direct : viaTor).fps));
  // Who shows a screen looks at another window. In a hidden tab the timer runs only once a second and the preview is slow too, so
  // the pictures come from the track itself. Firefox cannot do this and sends fewer of them.
  if (Processor) void (async () => {
    const reader = new Processor({ track, maxBufferSize: 1 }).readable.getReader();
    for (let next; !(next = await reader.read()).done; ) {
      latest?.close(); latest = undefined;
      if ((fromTrack || document.hidden) && encoder.state !== "closed") { latest = next.value as VideoFrame; takenAt = performance.now(); tick(); } else next.value.close();
    }
  })().catch(e => console.error(e));

  return {
    // Called once a second with how much longer than usual the pictures are on their way.
    adapt(lagMs: number) { rate = Math.min(maxRate(), Math.max(MIN_RATE, rate * (lagMs > 1500 ? 0.5 : lagMs > way.slow ? 0.8 : lagMs < way.fine && performance.now() > holdUntil ? way.growth : 1))); },
    // Someone further on cannot keep up.
    slowDown() { rate = Math.max(MIN_RATE, rate * 0.7); holdUntil = performance.now() + 6000; },
    // Whether everyone who watches is connected directly.
    setDirect(all: boolean) {
      if (!all && way === direct) rate = Math.min(rate, START_RATE);
      if (all && way !== direct && ofScreen) rate = 1_200_000; // the full size at once
      way = all ? direct : viaTor;
    },
    // Whether everyone who watches knows AV1.
    setAv1(all: boolean) { wantsAv1 = all; },
    wholePicture() { needKey = true; },
    stats: () => ({ codec: sentCodec.startsWith("av01") ? "AV1" : "VP9", width: canvas.width, height: canvas.height, ...sent.read() }),
    stop() { clearInterval(timer); track!.stop(); latest?.close(); latest = undefined; preview.srcObject = null; if (encoder.state !== "closed") encoder.close(); }
  };
}

// soundDelay: how long after it was recorded the voice of this member is heard here, if it is heard.
export function createScreen(canvas: HTMLCanvasElement, soundDelay: () => number | undefined, onVisible: (visible: boolean) => void) {
  const draw = canvas.getContext("2d")!, got = counter();
  let decoder: VideoDecoder | undefined, visible = false, ownDelay: number | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: { time: number; packet: Uint8Array }[] = [], newest = -1;
  const show = (on: boolean) => { if (visible !== on) onVisible(visible = on); };
  const close = () => { if (decoder && decoder.state !== "closed") decoder.close(); decoder = undefined; };
  const open = (codec: string) => {
    const created = new VideoDecoder({
      output(frame) {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) { canvas.width = frame.displayWidth; canvas.height = frame.displayHeight; }
        draw.drawImage(frame, 0, 0); canvas.dataset.at = String(frame.timestamp / 1000); frame.close();
        if (decoder === created) show(true);
      },
      error: e => console.error(e)
    });
    created.configure({ codec, optimizeForLatency: true, hardwareAcceleration: "prefer-software" });
    return created;
  };
  function decode({ time, packet }: { time: number; packet: Uint8Array }) {
    const key = isKey(packet);
    // Every whole picture gets a new decoder: the old one may hang when the size changes.
    if (key) { close(); decoder = open(packet[0]! & IN_AV1 ? AV1 : VP9); }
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
