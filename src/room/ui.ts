import { connectTor } from "#tor";
import { log, showNow } from "./debug.ts";
import { createBlame, createDirect, type LineStats, type Network } from "./direct.ts";
import { createLink, type Link, type Message } from "./link.ts";
import { createSound, type Player } from "./sound.ts";
import { createScreen, openCamera, PICTURE_OFF, type Camera, type Screen } from "./video.ts";

// The member who opens the room publishes an .onion address, the others connect to it, and the room passes everything on to the
// rest. Pictures have a second connection with its own path through Tor, so that they do not hold up the voice.
// In a direct room a guest who agreed to it also gets a WebRTC connection to the room, which then carries everything.
// Without that agreement no WebRTC starts, so no one learns an IP address. If it does not open or breaks, Tor goes on.
const VERSION = 3; // raise it when pages of different versions stop understanding each other
const MAX_MEMBERS = 5;
const ADDRESS = /^[a-z2-7]{56}$/, DIRECT_MARK = ".direct";

type Member = { id: number; name: string; melody: boolean; direct: boolean; card: HTMLElement; player: Player; screen: Screen };
type Guest = { name: string; link: Link; token: string; pictures?: Link; direct?: [Link, Link]; way?: ReturnType<typeof createDirect>; blame?: ReturnType<typeof createBlame>; askedAt: number };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const members = new Map<number, Member>();
let myId = 0, roundTrips: Record<number, number> = {}, sound: Awaited<ReturnType<typeof createSound>>;

const cleanName = (name: unknown) => String(name ?? "").trim().slice(0, 32) || "Guest";
const reason = (e: any) => String(e?.message ?? e).replace(/[a-z2-7]{56}(\.onion)?/g, "the room").slice(0, 160);
const pause = (ms: number) => new Promise(ok => setTimeout(ok, ms));

let clock: ReturnType<typeof setInterval> | undefined;
function status(text: string, waiting = false, hint = "") {
  clearInterval(clock); if (text) log(text);
  const from = Date.now();
  const show = () => { const s = Math.round((Date.now() - from) / 1000); $("status").textContent = waiting ? `${text} ${s} s${s >= 60 ? hint : ""}` : text; };
  show();
  if (waiting) clock = setInterval(show, 1000);
}

// ---- way of the connection --------------------------------------------------------
let directRoom = false, directIds = new Set<number>(); // guests connected to the room directly
const notes = new Map<number, string>();
const TRYING = "Through Tor, trying a direct connection…";
const lines = new Map<number, LineStats>(); // direct lines of this page: to the guests, or of a guest to the room (1)
const nameOf = (id: number) => members.get(id)?.name ?? `member ${id}`;
const isDirect = (id: number) => [id, myId].every(i => i === 1 || directIds.has(i));
function showWays() {
  for (const m of members.values()) if (m.direct !== isDirect(m.id)) { m.direct = !m.direct; m.player.setDirect(m.direct); }
  camera?.setDirect(members.size > 0 && [...members.values()].every(m => m.direct));
  for (const m of members.values()) refresh(m);
}

// ---- room ------------------------------------------------------------------------
const TOR_HINT = ". This is long: your network may block Tor.";
const tor = () => { status("1 of 2. Connecting to Tor…", true, TOR_HINT); return connectTor((text: string) => log(`Tor: ${text}`)); };

async function openRoom(name: string) {
  const client = await tor();
  status("2 of 2. Publishing the room address…", true);
  const service = client.host(crypto.getRandomValues(new Uint8Array(32)), 80);
  const guests = new Map<number, Guest>();
  let next = 2;
  const main = (g: Guest) => g.direct?.[0] ?? g.link, picturesTo = (g: Guest) => g.direct?.[1] ?? g.pictures;
  const everyone = (m: Message, except?: number) => { for (const [id, g] of guests) if (id !== except) main(g).send(m); };
  const askWholePicture = (id: number, slow: boolean) => {
    const guest = guests.get(id), link = guest && picturesTo(guest); if (!link || performance.now() - guest.askedAt < 2000) return;
    guest.askedAt = performance.now(); link.send({ t: "whole picture", slow });
  };
  const passPicture = (from: number, packet: Uint8Array) => {
    for (const [id, g] of guests) if (id !== from && picturesTo(g)?.picture(from, packet)) askWholePicture(from, true);
  };
  const startPictures = (to: number) => { camera?.wholePicture(); for (const other of guests.keys()) if (other !== to) askWholePicture(other, false); };
  const takeSound = (id: number, packet: Uint8Array) => {
    members.get(id)?.player.play(packet);
    for (const [other, g] of guests) if (other !== id) main(g).sound(id, packet);
  };
  const takePicture = (id: number, packet: Uint8Array) => { members.get(id)?.screen.play(packet); passPicture(id, packet); };
  const takeMessage = (id: number, m: Message) => {
    if (m.t === "source") {
      const melody = m.melody === true;
      everyone({ t: "source", id, melody }, id);
      setMelody(id, melody);
    } else if (m.t === "pong") roundTrips[id] = Math.max(0, performance.now() - Number(m.at));
    else if (m.t === "signal") void guests.get(id)?.way?.receive(m.signal);
    else if (m.t === "no direct") { notes.set(id, "Through Tor, a direct connection did not open"); guests.get(id)?.blame?.theirs(m.network); showWays(); }
  };
  const leave = (id: number) => {
    const guest = guests.get(id); if (!guest) return;
    guests.delete(id); guest.way?.stop();
    for (const link of [guest.link, guest.pictures, ...guest.direct ?? []]) link?.close();
    delete roundTrips[id]; lines.delete(id); directIds.delete(id); notes.delete(id);
    everyone({ t: "left", id }); removeMember(id);
  };
  const goDirect = (id: number, guest: Guest) => {
    const blame = guest.blame = createBlame(() => nameOf(id), text => { log(`Direct, ${nameOf(id)}: WHO IS IN THE WAY: ${text}`); notes.set(id, `Through Tor: ${text}`); });
    const failed = (why: string, network?: Network) => { log(`Direct, ${nameOf(id)}: failed, ${why}`); guest.link.send({ t: "no direct", network }); notes.set(id, `Through Tor: ${why}`); blame.mine(network); showWays(); };
    const lost = () => {
      if (!guest.direct) return;
      const old = guest.direct; guest.direct = undefined; for (const link of old) link.close();
      if (!guests.has(id)) return;
      if (!guest.link.alive()) return leave(id);
      log(`Direct, ${nameOf(id)}: broke, back to Tor`); lines.delete(id);
      directIds.delete(id); notes.set(id, TRYING); blame.reset(); showWays();
      guest.pictures?.restart(); startPictures(id);
      setTimeout(() => { if (guests.has(id)) void guest.way?.call(); }, 3000);
    };
    guest.way = createDirect(signal => guest.link.send({ t: "signal", signal }), {
      open([voice, pictures]) {
        if (!guests.has(id)) return;
        guest.direct = [
          createLink(voice, { message: m => takeMessage(id, m), sound: (_, packet) => takeSound(id, packet), end: lost }),
          createLink(pictures, { message() {}, picture: (_, packet) => takePicture(id, packet), end: lost })
        ];
        log(`Direct, ${nameOf(id)}: OPEN`);
        directIds.add(id); notes.delete(id); showWays(); startPictures(id);
      },
      log: text => log(`Direct, ${nameOf(id)}: ${text}`), stats: stats => lines.set(id, stats),
      failed,
      closed() { if (!guest.direct) failed("the direct connection broke"); }
    });
    notes.set(id, TRYING);
    void guest.way.call();
  };

  void (async () => {
    for (let stream: any; (stream = await service.accept()); ) {
      // One of the two: a member, or the pictures of a member.
      let id = 0, picturesOf = 0;
      const link: Link = createLink(stream, {
        message(m) {
          if (id) return takeMessage(id, m);
          if (picturesOf) return;
          if (m.t === "hello") {
            if (m.version !== VERSION) { link.send({ t: "old page" }); setTimeout(link.close, 2000); return; }
            if (guests.size + 1 >= MAX_MEMBERS) return link.send({ t: "full" });
            id = next++; if (next > 255) next = 2;
            const guestName = cleanName(m.name), melody = m.melody === true, token = crypto.randomUUID();
            link.send({ t: "welcome", version: VERSION, id, token, direct: directRoom, members: [{ id: 1, name, melody: isMelody() }, ...[...guests].map(([id, g]) => ({ id, name: g.name, melody: members.get(id)?.melody }))] });
            const guest: Guest = { name: guestName, link, token, askedAt: -Infinity };
            guests.set(id, guest);
            everyone({ t: "joined", id, name: guestName, melody }, id);
            if (directRoom && m.direct === true) goDirect(id, guest);
            addMember(id, guestName, melody);
          } else if (m.t === "pictures") {
            const owner = guests.get(Number(m.id));
            if (!owner || owner.token !== m.token) return link.close();
            picturesOf = Number(m.id);
            const old = owner.pictures; owner.pictures = link; old?.close();
            if (!owner.direct) startPictures(picturesOf);
          }
        },
        sound(_, packet) { if (id) takeSound(id, packet); },
        picture(_, packet) { if (picturesOf) takePicture(picturesOf, packet); },
        end() {
          const owner = guests.get(picturesOf);
          if (owner?.pictures === link) {
            owner.pictures = undefined;
            if (!owner.direct) { members.get(picturesOf)?.screen.hide(); passPicture(picturesOf, PICTURE_OFF); }
          }
          if (id && !guests.get(id)?.direct) leave(id);
        }
      });
    }
  })().catch(() => status("The room no longer accepts new members."));

  await new Promise<void>((ok, fail) => {
    service.onStatus((_: string, reachable: boolean) => { if (reachable) ok(); });
    setTimeout(() => fail(new Error("Tor did not publish the address in 7 minutes")), 420_000);
  });
  myId = 1;
  announce = () => everyone({ t: "source", id: 1, melody: isMelody() });
  watchers = () => [...guests.values()].flatMap(g => picturesTo(g) ?? []);
  sound.onPacket = packet => { for (const g of guests.values()) main(g).sound(1, packet); };
  setInterval(() => { everyone({ t: "ping", at: performance.now(), roundTrips, direct: [...directIds] }); }, 3000);
  showRoom(name, service.address.replace(/\.onion$/, ""));
}

async function joinRoom(name: string, address: string) {
  const client = await tor();
  status("2 of 2. Looking for the room…", true, ". Is the tab with the room still open?");
  await enterRoom(client, name, address, 6);
}

async function enterRoom(client: any, name: string, address: string, attempts: number) {
  let stream: any;
  for (let attempt = 1; !stream; attempt++) {
    try { stream = await client.open(address + ".onion", 80, 0); }
    catch (e) { if (attempt >= attempts) throw new Error(`The room was not found: ${reason(e)}`); await pause(3000); }
  }
  await new Promise<void>((ok, fail) => {
    let inside = false, full = false, pictures: Link | undefined, direct: [Link, Link] | undefined, way: ReturnType<typeof createDirect> | undefined;
    const main = () => direct?.[0] ?? host;
    const blame = createBlame(() => nameOf(1), text => { log(`Direct, room: WHO IS IN THE WAY: ${text}`); notes.set(myId, `Through Tor: ${text}`); });
    const takeSound = (from: number, packet: Uint8Array) => members.get(from)?.player.play(packet);
    const takePicture = (from: number, packet: Uint8Array) => members.get(from)?.screen.play(packet);
    const takeWish = (m: Message) => { if (m.t === "whole picture") { camera?.wholePicture(); if (m.slow) camera?.slowDown(); } };
    const takeMessage = (m: Message) => {
      if (m.t === "joined") addMember(Number(m.id), cleanName(m.name), m.melody === true);
      if (m.t === "source") setMelody(Number(m.id), m.melody === true);
      if (m.t === "left") removeMember(Number(m.id));
      if (m.t === "signal") void way?.receive(m.signal);
      if (m.t === "no direct" && way) { notes.set(myId, "Through Tor, a direct connection did not open"); blame.theirs(m.network); showWays(); }
      if (m.t === "ping") {
        roundTrips = m.roundTrips ?? {}; main().send({ t: "pong", at: m.at });
        directIds = new Set((Array.isArray(m.direct) ? m.direct : []).map(Number)); if (direct) directIds.add(myId); else directIds.delete(myId);
        showWays();
      }
    };
    const openPictures = async (token: string): Promise<void> => {
      // Every attempt takes a new path through Tor, and a path that does not open in time is given up.
      for (let path = 1; inside; path = path % 100 + 1) {
        try {
          const opening = client.open(address + ".onion", 80, path);
          const second = await Promise.race([opening, pause(40_000)]) as any;
          if (!second) { void opening.then((late: any) => late.close()).catch(() => {}); continue; }
          await new Promise<void>(over => {
            const opened = pictures = createLink(second, {
              message: takeWish, picture: takePicture,
              end() { pictures = undefined; if (!direct) for (const m of members.values()) m.screen.hide(); over(); }
            });
            opened.send({ t: "pictures", id: myId, token });
            camera?.wholePicture();
            if (!inside) opened.close();
          });
        } catch { /* the next attempt follows */ }
        await pause(3000);
      }
    };
    const goDirect = () => {
      const failed = (why: string, network?: Network) => { log(`Direct, room: failed, ${why}`); host.send({ t: "no direct", network }); notes.set(myId, `Through Tor: ${why}`); blame.mine(network); showWays(); };
      const lost = () => {
        if (!direct) return;
        const old = direct; direct = undefined; for (const link of old) link.close();
        if (!inside) return;
        if (!host.alive()) return over();
        log("Direct, room: broke, back to Tor"); lines.clear();
        directIds.delete(myId); notes.set(myId, TRYING); blame.reset(); showWays();
        pictures?.restart(); camera?.wholePicture();
      };
      way = createDirect(signal => host.send({ t: "signal", signal }), {
        open([voice, shown]) {
          if (!inside) return;
          direct = [createLink(voice, { message: takeMessage, sound: takeSound, end: lost }), createLink(shown, { message: takeWish, picture: takePicture, end: lost })];
          log("Direct, room: OPEN");
          directIds.add(myId); notes.delete(myId); showWays(); camera?.wholePicture();
        },
        log: text => log(`Direct, room: ${text}`), stats: stats => lines.set(1, stats),
        failed,
        closed() { if (!direct) failed("the direct connection broke"); }
      });
      notes.set(myId, TRYING);
    };
    const over = () => {
      if (!inside) return;
      inside = false; way?.stop(); pictures?.close(); for (const link of direct ?? []) link.close();
      sound.onPacket = undefined; watchers = () => []; directIds.clear(); notes.clear(); lines.clear();
      for (const id of [...members.keys()]) removeMember(id);
      status("The connection broke. Entering again…", true);
      void enterRoom(client, name, address, 8).catch(() => status("The room is gone. Ask for a new link."));
    };
    const host: Link = createLink(stream, {
      message(m) {
        const refusal = m.t === "full" ? "The room is full."
          : m.t === "old page" || m.t === "welcome" && m.version !== VERSION ? "You and the room have different versions of this page. Reload it with Ctrl+F5, both of you, and open a new room." : "";
        if (refusal) { full = true; fail(new Error(refusal)); host.close(); return; }
        if (m.t === "welcome" && !inside) {
          inside = true; myId = Number(m.id);
          showRoom(name, address);
          if (directRoom && m.direct === true) goDirect();
          for (const other of m.members) addMember(Number(other.id), cleanName(other.name), other.melody === true);
          sound.onPacket = packet => main().sound(myId, packet);
          watchers = () => [direct?.[1] ?? pictures].flatMap(link => link ?? []);
          void openPictures(String(m.token));
          ok();
        } else if (inside) takeMessage(m);
      },
      sound: takeSound,
      end() {
        if (!inside) { if (!full) fail(new Error("The room closed the connection.")); return; }
        if (!direct) over();
      }
    });
    announce = () => main().send({ t: "source", melody: isMelody() });
    host.send({ t: "hello", version: VERSION, name, melody: isMelody(), direct: directRoom });
  });
}

// ---- microphone and camera -----------------------------------------------------------
const source = $<HTMLSelectElement>("source"), cameraList = $<HTMLSelectElement>("camera");
let used = "", announce = () => {};
let camera: Camera | undefined, cameraRequest = 0, watchers: () => Link[] = () => [];
const isMelody = () => used === "melody";
const deviceError = (e: any, device: string) => e?.name === "NotAllowedError" ? `The ${device} is not allowed. Allow it in the browser.`
  : e?.name === "NotFoundError" || e?.name === "OverconstrainedError" ? `This ${device} was not found.`
  : e?.name === "NotReadableError" ? `The ${device} is busy in another program.` : reason(e);

async function listDevices() {
  // Until access is allowed the browser gives no names, and the lists have nothing to offer.
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.label && !["", "default", "communications"].includes(d.deviceId));
  for (const [list, kind] of [[source, "audioinput"], [cameraList, "videoinput"]] as const) {
    const chosen = list.value;
    for (const old of list.querySelectorAll("[data-device]")) old.remove();
    list.querySelector("[value='']")!.after(...devices.filter(d => d.kind === kind).map(d => { const o = new Option(d.label, d.deviceId); o.dataset.device = ""; return o; }));
    list.value = [...list.options].some(o => o.value === chosen) ? chosen : "";
  }
}
async function changeSource() {
  $("source-error").textContent = "";
  if (!sound) return;
  const wanted = source.value;
  try { await sound.use(wanted); used = wanted; showMySource(); announce(); }
  catch (e) { $("source-error").textContent = deviceError(e, "microphone"); if (source.value === wanted) source.value = used; }
  await listDevices();
}
async function lostMicrophone() {
  source.value = "";
  await changeSource();
  $("source-error").textContent ||= "The microphone was disconnected. The default one is on now.";
}
async function changeCamera() {
  $("camera-error").textContent = "";
  if (!myCard) return; // the camera starts together with the room
  const mine = ++cameraRequest, wanted = cameraList.value;
  if (camera) { camera.stop(); camera = undefined; delete myCard.dataset.video; showMyPicture(); for (const link of watchers()) link.picture(myId, PICTURE_OFF); }
  if (wanted === "off") return;
  try {
    const opened = await openCamera(wanted, directRoom, myCard.querySelector("video")!,
      packet => { for (const link of watchers()) if (link.picture(myId, packet)) camera?.wholePicture(); },
      () => { if (mine === cameraRequest) { cameraList.value = "off"; void changeCamera().then(() => { $("camera-error").textContent = "The camera was disconnected."; }); } });
    if (mine !== cameraRequest) return opened.stop();
    camera = opened; myCard.dataset.video = ""; showWays();
  } catch (e) { if (mine === cameraRequest) { cameraList.value = "off"; $("camera-error").textContent = deviceError(e, "camera"); } }
  await listDevices();
}
source.onchange = changeSource;
cameraList.onchange = changeCamera;
navigator.mediaDevices?.addEventListener("devicechange", () => void listDevices());
void listDevices().catch(() => {});

// ---- interface -------------------------------------------------------------------
function makeCard(name: string, me = false) {
  const card = document.createElement("li");
  const avatar = document.createElement("div"), title = document.createElement("strong"), state = document.createElement("span"), quality = document.createElement("span");
  const picture = document.createElement(me ? "video" : "canvas");
  avatar.className = "avatar"; avatar.textContent = [...name][0]!.toUpperCase();
  picture.className = "picture"; if (me) (picture as HTMLVideoElement).playsInline = true;
  title.textContent = me ? `${name} (you)` : name;
  state.className = "state"; state.textContent = me ? "Your sound" : "Waiting for sound…";
  quality.className = "quality";
  const way = document.createElement("span"); way.className = "way";
  card.append(avatar, picture, title, state, way, quality);
  $("members").append(card);
  return card;
}
function addMember(id: number, name: string, melody: boolean) {
  if (!Number.isInteger(id) || id === myId || members.has(id) || members.size >= MAX_MEMBERS) return;
  const card = makeCard(name);
  const player = sound.createPlayer();
  const screen = createScreen(card.querySelector("canvas")!, player.delay, visible => { if (visible) card.dataset.video = ""; else delete card.dataset.video; });
  members.set(id, { id, name, melody, direct: false, card, screen, player }); log(`${name} is in the room`);
  showWays();
}
function setMelody(id: number, melody: boolean) {
  const member = members.get(id); if (!member) return;
  member.melody = melody; refresh(member);
}
function showMySource() {
  if (myCard) myCard.querySelector(".state")!.textContent = isMelody() ? "Your melody, no voice" : "Your microphone";
}
const describe = (p?: { width: number; height: number; fps: number; kbps: number }) => p ? `${p.width}×${p.height} · ${p.fps} pictures/s · ${p.kbps} kbit/s` : "";
function showMyPicture() { myCard!.querySelector(".quality")!.textContent = describe(camera?.stats()); }
function removeMember(id: number) {
  const member = members.get(id); if (!member) return;
  member.player.stop(); member.screen.hide(); member.card.remove(); members.delete(id); log(`${member.name} left`);
  showWays();
}
function refresh(member: Member) {
  member.card.querySelector(".quality")!.textContent = describe(member.screen.stats());
  member.card.querySelector(".way")!.textContent = member.direct ? "Direct connection" : notes.get(member.id) ?? notes.get(myId) ?? "Through Tor";
  const state = member.card.querySelector<HTMLElement>(".state")!;
  const { bufferMs, breaks, silentMs } = member.player.stats();
  if (silentMs === Infinity) return;
  // Half of each round trip to the room, one packet, and what waits in the buffer.
  const way = ((roundTrips[member.id] ?? 0) + (roundTrips[myId] ?? 0)) / 2;
  const lost = silentMs > 5000;
  state.textContent = lost ? "No sound arrives…" : `${member.melody ? "Melody, no voice" : "Microphone"} · delay ${((way + 60 + bufferMs) / 1000).toFixed(1)} s · breaks ${breaks}`;
  state.dataset.tone = lost ? "bad" : "good";
}
// The parts of the delay, so that it is clear which one is to blame.
const heardBreaks = new Map<number, number>();
let mySize = "";
function showNumbers() {
  const text: string[] = [];
  for (const m of members.values()) {
    const s = m.player.stats(), way = ((roundTrips[m.id] ?? 0) + (roundTrips[myId] ?? 0)) / 2, line = lines.get(m.id), ms = Math.round;
    const before = heardBreaks.get(m.id) ?? 0; heardBreaks.set(m.id, s.breaks);
    if (s.breaks > before) log(`${m.name}: the voice ran dry, the reserve is now ${ms(s.targetMs)} ms`);
    text.push(`${m.name}: ${m.direct ? "direct" : "Tor"}`,
      s.silentMs === Infinity ? "  no voice yet" : `  voice delay ${ms(way + 60 + s.bufferMs + s.speakersMs)} ms = line ${ms(way)} + packet 60 + reserve ${ms(s.bufferMs)} + speakers ${ms(s.speakersMs)}`,
      `  lost packets ${s.lost}, ran dry ${s.breaks}, last voice ${s.silentMs === Infinity ? "never" : `${ms(s.silentMs)} ms ago`}`);
    const picture = describe(m.screen.stats()); if (picture) text.push(`  picture ${picture}`);
    if (line) text.push(`  line ${line.path}, round trip ${line.rttMs} ms`, `  sending ${line.kbps} kbit/s, waiting: voice ${line.voiceQueue} B, pictures ${ms(line.pictureQueue / 1024)} KB, voice packets given up ${line.dropped}`);
  }
  if (camera) {
    const { width, height, kbps } = camera.stats(), size = `${width}×${height}`;
    text.push(`My picture: ${size}, ${kbps} kbit/s, late by ${watchers().map(link => Math.round(Math.max(0, link.lag()))).join(", ") || "-"} ms`);
    if (size !== mySize) log(`My picture is now ${mySize = size}`);
  }
  showNow(text);
}
let myCard: HTMLElement | undefined;
function showRoom(name: string, address: string) {
  status("");
  if (myCard) return;
  $("enter").hidden = true; $("room").hidden = false;
  $<HTMLInputElement>("invite").value = location.protocol === "file:" ? address : `${location.href.split("#")[0]}#${address}`;
  if (directRoom) $<HTMLInputElement>("invite").value += DIRECT_MARK;
  $("controls").before($("devices"));
  myCard = makeCard(name, true); showMySource();
  setInterval(() => {
    myCard!.style.setProperty("--level", String(sound.level()));
    for (const m of members.values()) m.card.style.setProperty("--level", String(m.player.level()));
  }, 80);
  setInterval(() => {
    for (const m of members.values()) refresh(m);
    // ponytail: one quality for everyone, set by the slowest member. Several qualities if rooms grow.
    camera?.adapt(Math.max(0, ...watchers().map(link => link.lag())));
    showNumbers(); showMyPicture();
  }, 1000);
  void changeCamera();
}

const invited = location.hash.slice(1);
const code = $<HTMLInputElement>("code"), connection = $<HTMLSelectElement>("connection");
const lastPart = () => code.value.trim().split("#").pop()!;
const read = () => { const address = lastPart().replace(DIRECT_MARK, "").replace(/\.onion$/, ""); if (!ADDRESS.test(address)) throw new Error("This is not a room link."); return address; };
// A direct room shows the IP address, so the guest chooses before anything is connected.
code.oninput = () => { const direct = lastPart().endsWith(DIRECT_MARK); $("direct-choice").hidden = !direct; $("join").hidden = direct; };
if (ADDRESS.test(invited.replace(DIRECT_MARK, ""))) { code.value = invited; $("opening").hidden = true; }
code.oninput(new Event("input"));
connection.onchange = () => { $("direct-hint").hidden = connection.value !== "direct"; };
connection.onchange(new Event("change"));

async function enter(run: (name: string) => Promise<void>) {
  const buttons = document.querySelectorAll<HTMLButtonElement>("#enter button");
  buttons.forEach(b => { b.disabled = true; });
  try {
    if (!sound) {
      const wanted = source.value;
      sound = await createSound(wanted); used = wanted; sound.onLost = lostMicrophone;
      if (source.value !== wanted) await changeSource(); else await listDevices();
    }
    await run(cleanName($<HTMLInputElement>("name").value));
  } catch (e: any) {
    status(sound ? reason(e) : deviceError(e, "microphone"));
    buttons.forEach(b => { b.disabled = false; });
  }
}
$("open").onclick = () => enter(name => { directRoom = connection.value === "direct"; return openRoom(name); });
const join = (direct: boolean) => enter(async name => { const address = read(); directRoom = direct; await joinRoom(name, address); });
$("join").onclick = $("join-tor").onclick = () => join(false);
$("join-direct").onclick = () => join(true);
$("copy").onclick = async () => {
  const input = $<HTMLInputElement>("invite");
  try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand("copy"); }
  $("copy").textContent = "Copied"; setTimeout(() => { $("copy").textContent = "Copy"; }, 1500);
};
$("mute").onclick = () => {
  const muted = sound.toggleMute();
  $("mute").textContent = muted ? "Unmute" : "Mute"; $("mute").setAttribute("aria-pressed", String(muted));
};
$("leave").onclick = () => { history.replaceState(null, "", location.href.split("#")[0]); location.reload(); };
