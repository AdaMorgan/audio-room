// Records, compresses, decompresses and plays sound. Knows nothing about the network.
const RATE = 48_000;
const PACKET_MS = 60;
const VOICE = 24_000, SCREEN_THROUGH_TOR = 32_000, MUSIC = 64_000; // bits per second. With MUSIC through Tor the pictures stopped and the voice broke more often.
const PACKET = RATE * PACKET_MS / 1000;
const TOR_BUFFER = 0.4, DIRECT_BUFFER = 0.12; // seconds of sound kept in reserve

// Runs on the audio thread. "recorder" hands out packets, "player" keeps a buffer that hides the uneven delivery of Tor.
const WORKLET = `
registerProcessor("recorder", class extends AudioWorkletProcessor {
  packet = new Float32Array(${PACKET}); have = 0;
  process([input]) {
    const samples = input[0] ?? new Float32Array(128);
    // A packet is not a whole number of blocks, so a block may end one packet and begin the next.
    for (let at = 0; at < samples.length; ) {
      const part = samples.subarray(at, at + ${PACKET} - this.have);
      this.packet.set(part, this.have); this.have += part.length; at += part.length;
      if (this.have === ${PACKET}) { this.port.postMessage(this.packet, [this.packet.buffer]); this.packet = new Float32Array(${PACKET}); this.have = 0; }
    }
    return true;
  }
});
registerProcessor("player", class extends AudioWorkletProcessor {
  parts = []; at = 0; queued = 0; playing = false; target = ${RATE * TOR_BUFFER}; least = ${RATE * TOR_BUFFER * 0.75}; breaks = 0; calm = 0; tick = 0; alive = true;
  direct = false; end = undefined; lost = 0; low = Infinity; excess = 0; late = 0;
  // Direct only. Every two seconds: what lay unused in the reserve all that time is too much. It is skipped in a pause of the speech,
  // or at once when there is a lot of it or no pause comes. The reserve itself shrinks too as long as nothing breaks.
  tidy(length) {
    this.low = Math.min(this.low, this.queued);
    if ((this.calm += length) < ${RATE * 2}) return;
    this.calm = 0;
    this.excess = Math.max(0, this.low - Math.max(${RATE * 0.04}, this.target - ${PACKET})); this.late = this.excess >= ${PACKET} ? this.late + 1 : 0; this.low = Infinity;
    this.target = Math.max(this.target * 0.85, this.least);
  }
  skip() {
    while (this.at === 0 && this.parts.length > 1 && this.excess >= this.parts[0].samples.length) {
      if (this.excess < ${RATE * 0.25} && this.late < 3 && this.parts[0].samples.some(x => Math.abs(x) > 0.01)) return;
      const { length } = this.parts.shift().samples; this.queued -= length; this.excess -= length;
    }
  }
  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (!data) { this.alive = false; return; }
      if (data.start) { // the way of the sound has changed
        this.direct = data.direct; this.end = undefined; this.low = Infinity; this.excess = 0; this.late = 0;
        this.target = data.start; this.least = data.direct ? data.start : data.start * 0.75; this.calm = 0;
        while (this.parts.length > 1 && this.queued > this.target) { this.queued -= this.parts.shift().samples.length - this.at; this.at = 0; }
        return;
      }
      // A lost packet leaves silence of the same length, otherwise every loss would eat up the reserve.
      const gap = this.end === undefined ? 0 : Math.round((data.time - this.end) * ${RATE / 1000});
      if (gap > ${RATE * 0.01} && gap < ${RATE}) {
        this.lost += Math.round(gap / ${PACKET});
        if (this.direct && this.playing) { this.parts.push({ samples: new Float32Array(gap), time: this.end }); this.queued += gap; }
      }
      this.end = data.time + data.samples.length / ${RATE / 1000};
      this.parts.push(data); this.queued += data.samples.length;
      // Too much is waiting: catch up by skipping the oldest sound.
      if (this.queued > this.target + ${RATE}) while (this.queued > this.target) { this.queued -= this.parts.shift().samples.length - this.at; this.at = 0; }
    };
  }
  process(_, [output]) {
    const out = output[0];
    if (!this.playing && this.queued >= this.target) this.playing = true;
    // Which moment of the speaker sounds now, and when "now" is.
    const moment = this.playing && this.parts.length ? { spoken: this.parts[0].time + this.at / ${RATE / 1000}, heard: currentTime } : undefined;
    if (this.playing) {
      for (let i = 0; i < out.length; i++) {
        if (!this.parts.length) {
          // Ran dry: wait for a larger buffer before playing again.
          this.playing = false; this.breaks++; this.calm = 0; this.low = Infinity; this.excess = 0;
          this.target = Math.min(this.target * 1.4, this.direct ? ${RATE * 0.5} : ${RATE * 2}); break;
        }
        out[i] = this.parts[0].samples[this.at++]; this.queued--;
        if (this.at === this.parts[0].samples.length) { this.parts.shift(); this.at = 0; this.skip(); }
      }
      if (this.direct) { if (this.playing) this.tidy(out.length); }
      else if ((this.calm += out.length) > ${RATE * 30}) { this.calm = 0; this.target = Math.max(this.target * 0.85, this.least); }
    }
    if (++this.tick % 20 === 0) this.port.postMessage({ queued: this.queued, breaks: this.breaks, target: this.target, lost: this.lost, moment });
    return this.alive;
  }
});`;

// Firefox and phones play only through the device that the system has chosen.
export const canChooseSpeakers = "AudioContext" in globalThis && "setSinkId" in AudioContext.prototype;

export type Player = ReturnType<Awaited<ReturnType<typeof createSound>>["createPlayer"]>;

const samples = new Float32Array(1024);
function levelOf(meter: AnalyserNode) {
  meter.getFloatTimeDomainData(samples);
  return Math.min(1, Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length) * 12);
}

function melody(context: AudioContext) {
  const volume = new GainNode(context, { gain: 0 });
  const oscillator = new OscillatorNode(context, { type: "triangle" });
  oscillator.connect(volume); oscillator.start();
  const base = 220 * 2 ** (Math.floor(Math.random() * 12) / 12), notes = [0, 4, 7, 12, 7, 4];
  let step = 0;
  const timer = setInterval(() => {
    const at = context.currentTime + 0.05;
    oscillator.frequency.setValueAtTime(base * 2 ** (notes[step++ % notes.length]! / 12), at);
    volume.gain.setValueAtTime(0, at);
    volume.gain.linearRampToValueAtTime(0.12, at + 0.03);
    volume.gain.linearRampToValueAtTime(0, at + 0.4);
  }, 500);
  return { node: volume as AudioNode, stop() { clearInterval(timer); oscillator.stop(); volume.disconnect(); } };
}

// What the browser does with the voice before it gets here.
export type Processing = { echoCancellation: boolean; noiseSuppression: boolean; autoGainControl: boolean };

async function openMicrophone(context: AudioContext, deviceId: string, processing: Processing, onLost: () => void) {
  const audio = { deviceId: deviceId ? { exact: deviceId } : undefined, ...processing };
  const mediaStream = await navigator.mediaDevices.getUserMedia({ audio });
  const node = new MediaStreamAudioSourceNode(context, { mediaStream });
  const [track] = mediaStream.getAudioTracks();
  track!.onended = onLost;
  return { node: node as AudioNode, stop() { track!.stop(); node.disconnect(); } };
}

// A source is "melody", the id of a microphone, or "" for the default microphone. The page may change the processing: the next use() takes it.
export async function createSound(source: string, processing: Processing) {
  if (!("AudioEncoder" in globalThis)) throw new Error("This browser cannot compress sound. Use a recent Chrome, Edge or Firefox.");
  const context = new AudioContext({ sampleRate: RATE });
  await context.resume();
  // A data URL, because a page opened from a file may not load a blob here.
  await context.audioWorklet.addModule(`data:text/javascript,${encodeURIComponent(WORKLET)}`);

  const mute = new GainNode(context), meter = new AnalyserNode(context, { fftSize: 1024 });
  const recorder = new AudioWorkletNode(context, "recorder", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
  recorder.onprocessorerror = () => console.error("the recorder stopped");
  mute.connect(meter); mute.connect(recorder);

  // A packet is: the time of its first sample in milliseconds (4 bytes, the same clock as in the pictures), compressed sound.
  const encoder = new AudioEncoder({
    output: chunk => {
      const packet = new Uint8Array(4 + chunk.byteLength);
      new DataView(packet.buffer).setUint32(0, start + chunk.timestamp / 1000);
      chunk.copyTo(packet.subarray(4)); sound.onPacket?.(packet);
    },
    error: e => console.error(e)
  });
  let bitrate = 0, direct = false, high = false, screen: MediaStreamAudioSourceNode | undefined;
  // The sound of a screen goes past the mute button, and leaves some room for the voice on top of it.
  const screenVolume = new GainNode(context, { gain: 0.7 }); screenVolume.connect(recorder);
  const setBitrate = () => {
    const wanted = direct && (high || screen) ? MUSIC : screen ? SCREEN_THROUGH_TOR : VOICE;
    if (wanted === bitrate) return;
    encoder.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 1, bitrate: bitrate = wanted, opus: { frameDuration: PACKET_MS * 1000 } } as AudioEncoderConfig);
  };
  setBitrate();
  let time = 0, start = Infinity;
  recorder.port.onmessage = ({ data }) => {
    // When the recording began. Messages come late, never early, so the earliest guess is the best; it moves slowly after the clocks.
    const guess = performance.now() - PACKET_MS - time / 1000;
    start = guess < start || guess > start + 200 ? guess : start + 0.02;
    const audio = new AudioData({ format: "f32-planar", sampleRate: RATE, numberOfFrames: data.length, numberOfChannels: 1, timestamp: time, data });
    time += PACKET_MS * 1000;
    encoder.encode(audio); audio.close();
  };

  const chimes = new GainNode(context, { gain: 0.15 }); chimes.connect(context.destination);
  let current: { node: AudioNode; stop(): void } | undefined, request = 0;
  const sound = {
    onPacket: undefined as ((packet: Uint8Array) => void) | undefined,
    onLost: undefined as (() => void) | undefined,
    // The old source keeps playing until the new one is ready, and stays if the new one fails.
    async use(source: string) {
      const mine = ++request;
      const next = source === "melody" ? melody(context) : await openMicrophone(context, source, processing, () => sound.onLost?.());
      if (mine !== request) return next.stop();
      current?.stop();
      current = next; next.node.connect(mute);
    },
    level: () => levelOf(meter),
    // Whether everyone who listens is connected directly, and whether the member wants the best sound then.
    setQuality(allDirect: boolean, best: boolean) { direct = allDirect; high = best; setBitrate(); },
    // Sends the sound of a shared screen together with the voice. Undefined, or a screen without sound, ends it.
    setScreen(mediaStream: MediaStream | undefined) {
      screen?.disconnect(); screen = undefined;
      if (mediaStream?.getAudioTracks().length) { screen = new MediaStreamAudioSourceNode(context, { mediaStream }); screen.connect(screenVolume); }
      setBitrate();
    },
    // Silence is still sent, so an observer cannot tell who is speaking and the buffers do not run dry.
    toggleMute() { mute.gain.value = mute.gain.value ? 0 : 1; return !mute.gain.value; },
    // "" is the default device. Only for browsers where canChooseSpeakers is true.
    setSpeakers: (id: string): Promise<void> => (context as any).setSinkId(id),
    // Two notes, heard only here: up when someone comes, down when someone goes.
    chime(up: boolean) {
      (up ? [523, 784] : [784, 523]).forEach((frequency, i) => {
        const at = context.currentTime + i * 0.13, note = new OscillatorNode(context, { frequency }), volume = new GainNode(context, { gain: 0 });
        volume.gain.setValueAtTime(0, at); volume.gain.linearRampToValueAtTime(1, at + 0.01); volume.gain.exponentialRampToValueAtTime(0.001, at + 0.3);
        note.connect(volume).connect(chimes); note.onended = () => volume.disconnect(); note.start(at); note.stop(at + 0.3);
      });
    },

    createPlayer() {
      const node = new AudioWorkletNode(context, "player", { numberOfInputs: 0, outputChannelCount: [1] });
      const out = new AnalyserNode(context, { fftSize: 1024 }), volume = new GainNode(context);
      node.connect(out).connect(volume).connect(context.destination); // the level is measured before the volume
      let state = { queued: 0, breaks: 0, target: 0, lost: 0 }, last = -Infinity, delay = 0, delayAt = -Infinity, newest = -1;
      node.port.onmessage = ({ data }) => {
        state = data;
        if (!data.moment) return;
        // When the speakers give out this moment, on the clock of the page.
        const { contextTime, performanceTime } = context.getOutputTimestamp();
        const heard = contextTime && performanceTime ? performanceTime + (data.moment.heard - contextTime) * 1000 : performance.now() + (context.outputLatency || 0) * 1000;
        delay = heard - data.moment.spoken; delayAt = performance.now();
      };
      const open = () => {
        const decoder = new AudioDecoder({
          output: audio => { const part = new Float32Array(audio.numberOfFrames); audio.copyTo(part, { planeIndex: 0, format: "f32-planar" }); node.port.postMessage({ samples: part, time: audio.timestamp / 1000 }, [part.buffer]); audio.close(); },
          error: () => {}
        });
        decoder.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 1 });
        return decoder;
      };
      let decoder = open();
      return {
        play(packet: Uint8Array) {
          if (packet.length < 5) return;
          const time = new DataView(packet.buffer, packet.byteOffset).getUint32(0);
          if (time <= newest) return; // came the slow way after newer ones had come the fast way
          // The decoder counts the time on from its first packet and does not notice a gap, so after a gap it starts anew.
          if (newest >= 0 && time - newest > PACKET_MS * 1.5 && decoder.state !== "closed") decoder.close();
          newest = time; last = performance.now();
          if (decoder.state === "closed") decoder = open(); // a broken packet closes the decoder too
          decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: time * 1000, data: packet.subarray(4) as BufferSource }));
        },
        // Between the clock of the speaker and the moment it is heard here. Undefined while there is no sound.
        delay: () => performance.now() - delayAt < 3000 ? delay : undefined,
        setDirect(direct: boolean) { node.port.postMessage({ direct, start: RATE * (direct ? DIRECT_BUFFER : TOR_BUFFER) }); },
        // 1 is as it came. A little gradually, or every step would click.
        setVolume(value: number) { volume.gain.setTargetAtTime(value, context.currentTime, 0.02); },
        level: () => levelOf(out),
        stats: () => ({ bufferMs: state.queued / RATE * 1000, targetMs: state.target / RATE * 1000, speakersMs: (context.outputLatency || 0) * 1000, breaks: state.breaks, lost: state.lost, silentMs: performance.now() - last }),
        stop() { node.port.postMessage(null); node.disconnect(); out.disconnect(); volume.disconnect(); if (decoder.state !== "closed") decoder.close(); }
      };
    }
  };
  try { await sound.use(source); } catch (e) { void context.close(); throw e; }
  return sound;
}
