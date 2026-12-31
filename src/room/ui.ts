import { connectTor, defaultBridge, setBridge } from "#tor";
import { log, showNow } from "./debug.ts";
import { checkDirect, createBlame, createDirect, tellCheck, type Check, type LineStats } from "./direct.ts";
import { createLink, type Link, type Message } from "./link.ts";
import { canChooseSpeakers, createSound, type Player, type Processing } from "./sound.ts";
import { createScreen, openCamera, PICTURE_OFF, readsAv1, type Camera, type Limits, type Screen } from "./video.ts";

// The member who opens the room publishes an .onion address, the others connect to it, and the room passes everything on to the
// rest. Pictures have a second connection with its own path through Tor, so that they do not hold up the voice.
// In a direct room a guest who agreed to it also gets a WebRTC connection to the room, which then carries everything.
// Without that agreement no WebRTC starts, so no one learns an IP address. Until it opens, that guest and the room exchange only
// messages, no sound and no pictures. If it does not open, either of the two may choose to go on through Tor.
const VERSION = 5; // raise it when pages of different versions stop understanding each other
const MAX_MEMBERS = 5;
const ADDRESS = /^[a-z2-7]{56}$/, DIRECT_MARK = ".direct";

type Source = { melody: boolean; muted: boolean; sharing: boolean; av1: boolean }; // what a member sends as the sound, whether the picture is a screen, and whether pictures in AV1 can be shown there
type Member = Source & { id: number; name: string; direct: boolean; card: HTMLElement; player: Player; screen: Screen };
type Guest = { name: string; link: Link; token: string; tor: boolean; pictures?: Link; direct?: [Link, Link]; way?: ReturnType<typeof createDirect>; blame?: ReturnType<typeof createBlame>; stuck?(text: string): void; askedAt: number };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const members = new Map<number, Member>();
let myId = 0, roundTrips: Record<number, number> = {}, sound: Awaited<ReturnType<typeof createSound>>;

const sourceOf = (m: any): Source => ({ melody: m?.melody === true, muted: m?.muted === true, sharing: m?.sharing === true, av1: m?.av1 === true });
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
const TRYING = "Connecting directly, no sound until then…";
let waitingIds = new Set<number>(); // guests without a direct connection who have not gone on through Tor
const offers = new Map<number, () => void>(); // members to whom the direct connection did not open, and how to go on through Tor
let choseTor = false; // so that a guest who enters again after a break is not asked again
const lines = new Map<number, LineStats>(); // direct lines of this page: to the guests, or of a guest to the room (1)
let ownServer: RTCIceServer | undefined, roomServer: RTCIceServer | undefined; // the second one is what a guest uses, own or given
const wayName = (id: number) => /relay/.test(lines.get(myId === 1 ? id : 1)?.path ?? "") ? "Through a relay server" : "Direct connection";
const nameOf = (id: number) => members.get(id)?.name ?? `member ${id}`;
const isDirect = (id: number) => [id, myId].every(i => i === 1 || directIds.has(i));
function showWays() {
  for (const m of members.values()) if (m.direct !== isDirect(m.id)) { m.direct = !m.direct; m.player.setDirect(m.direct); }
  const allDirect = members.size > 0 && [...members.values()].every(m => m.direct);
  camera?.setDirect(allDirect); camera?.setAv1([...members.values()].every(m => m.av1)); sound?.setQuality(allDirect, highSound);
  for (const m of members.values()) refresh(m);
}

// ---- room ------------------------------------------------------------------------
const TOR_HINT = ". This is long: your network may block Tor.", BRIDGE_HINT = ". This is long: check the address of your own bridge and reload the page.";
const tor = () => { const own = useBridge(); status("1 of 2. Connecting to Tor…", true, own ? BRIDGE_HINT : TOR_HINT); return connectTor((text: string) => log(`Tor: ${text}`)); };

async function openRoom(name: string) {
  const client = await tor();
  status("2 of 2. Publishing the room address…", true);
  const service = client.host(crypto.getRandomValues(new Uint8Array(32)), 80);
  const guests = new Map<number, Guest>();
  let next = 2;
  const main = (g: Guest) => g.direct?.[0] ?? g.link, talks = (g: Guest) => g.tor || !!g.direct;
  const picturesTo = (g: Guest) => g.direct?.[1] ?? (g.tor ? g.pictures : undefined);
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
    for (const [other, g] of guests) if (other !== id && talks(g)) main(g).sound(id, packet);
  };
  const takePicture = (id: number, packet: Uint8Array) => { members.get(id)?.screen.play(packet); passPicture(id, packet); };
  const takeMessage = (id: number, m: Message) => {
    if (m.t === "source") {
      everyone({ t: "source", id, ...sourceOf(m) }, id);
      setSource(id, sourceOf(m));
    } else if (m.t === "pong") roundTrips[id] = Math.max(0, performance.now() - Number(m.at));
    else if (m.t === "signal") void guests.get(id)?.way?.receive(m.signal);
    else if (m.t === "no direct") { guests.get(id)?.stuck?.("No direct connection"); guests.get(id)?.blame?.theirs(m.network, m.heard, m.ports); }
    else if (m.t === "tor") throughTor(id);
  };
  const throughTor = (id: number) => {
    const guest = guests.get(id); if (!guest || guest.tor) return;
    guest.tor = true; offers.delete(id); notes.delete(id); log(`${nameOf(id)}: going on through Tor`); showWays();
    if (!guest.direct) { guest.pictures?.restart(); startPictures(id); }
  };
  const leave = (id: number) => {
    const guest = guests.get(id); if (!guest) return;
    guests.delete(id); guest.way?.stop();
    for (const link of [guest.link, guest.pictures, ...guest.direct ?? []]) link?.close();
    delete roundTrips[id]; lines.delete(id); directIds.delete(id); notes.delete(id); offers.delete(id);
    everyone({ t: "left", id }); removeMember(id); sound.chime(false);
  };
  const goDirect = (id: number, guest: Guest) => {
    const stuck = guest.stuck = (text: string) => {
      if (guest.tor || guest.direct) return;
      notes.set(id, text); offers.set(id, () => { guest.link.send({ t: "tor" }); throughTor(id); }); showWays();
    };
    const blame = guest.blame = createBlame(() => nameOf(id), (text, packets, details) => { for (const line of [`WHO IS IN THE WAY: ${text}`, ...packets ? [packets] : [], ...details]) log(`Direct, ${nameOf(id)}: ${line}`); stuck(`No direct connection: ${text}`); });
    const failed = (why: string, found?: Check, heard?: boolean) => { log(`Direct, ${nameOf(id)}: failed, ${why}`); guest.link.send({ t: "no direct", network: found?.network, heard, ports: found?.ports }); stuck(`No direct connection: ${why}`); tellMySide(found); blame.mine(found, heard); };
    const lost = () => {
      if (!guest.direct) return;
      const old = guest.direct; guest.direct = undefined; for (const link of old) link.close();
      if (!guests.has(id)) return;
      if (!guest.link.alive()) return leave(id);
      log(`Direct, ${nameOf(id)}: broke, trying again`); lines.delete(id); directIds.delete(id); blame.reset();
      if (guest.tor) { guest.pictures?.restart(); startPictures(id); }
      else { notes.set(id, TRYING); members.get(id)?.screen.hide(); passPicture(id, PICTURE_OFF); }
      showWays();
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
        directIds.add(id); notes.delete(id); offers.delete(id); showWays(); startPictures(id);
      },
      log: text => log(`Direct, ${nameOf(id)}: ${text}`), stats: stats => lines.set(id, stats),
      failed,
      closed() { if (!guest.direct) failed("the direct connection broke"); }
    }, ownServer);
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
            const guestName = cleanName(m.name), token = crypto.randomUUID();
            link.send({ t: "welcome", version: VERSION, id, token, direct: directRoom, server: directRoom && m.direct === true ? ownServer : undefined, members: [{ id: 1, name, ...mySource() }, ...[...guests].map(([id, g]) => ({ id, name: g.name, ...sourceOf(members.get(id)) }))] });
            const guest: Guest = { name: guestName, link, token, tor: !(directRoom && m.direct === true), askedAt: -Infinity };
            guests.set(id, guest);
            everyone({ t: "joined", id, name: guestName, ...sourceOf(m) }, id);
            if (!guest.tor) goDirect(id, guest);
            addMember(id, guestName, sourceOf(m)); sound.chime(true);
          } else if (m.t === "pictures") {
            const owner = guests.get(Number(m.id));
            if (!owner || owner.token !== m.token) return link.close();
            picturesOf = Number(m.id);
            const old = owner.pictures; owner.pictures = link; old?.close();
            if (owner.tor && !owner.direct) startPictures(picturesOf);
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
  announce = () => everyone({ t: "source", id: 1, ...mySource() });
  watchers = () => [...guests.values()].flatMap(g => picturesTo(g) ?? []);
  sound.onPacket = packet => { for (const g of guests.values()) if (talks(g)) main(g).sound(1, packet); };
  setInterval(() => { everyone({ t: "ping", at: performance.now(), roundTrips, direct: [...directIds], waiting: [...guests].flatMap(([id, g]) => talks(g) ? [] : id) }); }, 3000);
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
    let inside = false, full = false, throughTor = true, pictures: Link | undefined, direct: [Link, Link] | undefined, way: ReturnType<typeof createDirect> | undefined;
    const main = () => direct?.[0] ?? host;
    const goOn = () => {
      if (throughTor) return;
      throughTor = choseTor = true; offers.clear(); notes.delete(myId); log("Going on through Tor"); showWays();
      if (!direct) { pictures?.restart(); camera?.wholePicture(); }
    };
    const stuck = (text: string) => {
      if (throughTor || direct) return;
      notes.set(myId, text); offers.set(1, () => { host.send({ t: "tor" }); goOn(); }); showWays();
    };
    const blame = createBlame(() => nameOf(1), (text, packets, details) => { for (const line of [`WHO IS IN THE WAY: ${text}`, ...packets ? [packets] : [], ...details]) log(`Direct, room: ${line}`); stuck(`No direct connection: ${text}`); });
    const takeSound = (from: number, packet: Uint8Array) => members.get(from)?.player.play(packet);
    const takePicture = (from: number, packet: Uint8Array) => members.get(from)?.screen.play(packet);
    const takeWish = (m: Message) => { if (m.t === "whole picture") { camera?.wholePicture(); if (m.slow) camera?.slowDown(); } };
    const takeMessage = (m: Message) => {
      if (m.t === "joined") { addMember(Number(m.id), cleanName(m.name), sourceOf(m)); sound.chime(true); }
      if (m.t === "source") setSource(Number(m.id), sourceOf(m));
      if (m.t === "left") { removeMember(Number(m.id)); sound.chime(false); }
      if (m.t === "signal") void way?.receive(m.signal);
      if (m.t === "no direct" && way) { stuck("No direct connection"); blame.theirs(m.network, m.heard, m.ports); }
      if (m.t === "tor") goOn();
      if (m.t === "ping") {
        waitingIds = new Set((Array.isArray(m.waiting) ? m.waiting : []).map(Number));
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
    const goDirect = (server?: RTCIceServer) => {
      const failed = (why: string, found?: Check, heard?: boolean) => { log(`Direct, room: failed, ${why}`); host.send({ t: "no direct", network: found?.network, heard, ports: found?.ports }); stuck(`No direct connection: ${why}`); tellMySide(found); blame.mine(found, heard); };
      const lost = () => {
        if (!direct) return;
        const old = direct; direct = undefined; for (const link of old) link.close();
        if (!inside) return;
        if (!host.alive()) return over();
        log("Direct, room: broke, trying again"); lines.clear(); directIds.delete(myId); blame.reset();
        if (throughTor) { pictures?.restart(); camera?.wholePicture(); }
        else { notes.set(myId, TRYING); for (const m of members.values()) m.screen.hide(); }
        showWays();
      };
      way = createDirect(signal => host.send({ t: "signal", signal }), {
        open([voice, shown]) {
          if (!inside) return;
          direct = [createLink(voice, { message: takeMessage, sound: takeSound, end: lost }), createLink(shown, { message: takeWish, picture: takePicture, end: lost })];
          log("Direct, room: OPEN");
          directIds.add(myId); notes.delete(myId); offers.clear(); showWays(); camera?.wholePicture();
        },
        log: text => log(`Direct, room: ${text}`), stats: stats => lines.set(1, stats),
        failed,
        closed() { if (!direct) failed("the direct connection broke"); }
      }, server);
      notes.set(myId, TRYING);
    };
    const over = () => {
      if (!inside) return;
      inside = false; way?.stop(); pictures?.close(); for (const link of direct ?? []) link.close();
      sound.onPacket = undefined; watchers = () => []; directIds.clear(); waitingIds.clear(); notes.clear(); offers.clear(); lines.clear();
      for (const id of [...members.keys()]) removeMember(id);
      status("The connection broke. Entering again…", true);
      void enterRoom(client, name, address, 8).catch(() => { status("The room is gone. Ask for a new link."); keepAwake(false); });
    };
    const host: Link = createLink(stream, {
      message(m) {
        const refusal = m.t === "full" ? "The room is full."
          : m.t === "old page" || m.t === "welcome" && m.version !== VERSION ? "You and the room have different versions of this page. Reload it with Ctrl+F5, both of you, and open a new room." : "";
        if (refusal) { full = true; fail(new Error(refusal)); host.close(); return; }
        if (m.t === "welcome" && !inside) {
          inside = true; myId = Number(m.id);
          showRoom(name, address);
          throughTor = !directRoom || choseTor || m.direct !== true;
          if (!throughTor) {
            goDirect(roomServer = chooseServer(m.server));
            if (roomServer !== ownServer) void checkMySide(roomServer);
          }
          for (const other of m.members) addMember(Number(other.id), cleanName(other.name), sourceOf(other));
          sound.onPacket = packet => { if (direct || throughTor) main().sound(myId, packet); };
          watchers = () => [direct?.[1] ?? (throughTor ? pictures : undefined)].flatMap(link => link ?? []);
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
    announce = () => main().send({ t: "source", ...mySource() });
    host.send({ t: "hello", version: VERSION, name, ...mySource(), direct: directRoom && !choseTor });
  });
}

// ---- microphone and camera -----------------------------------------------------------
const source = $<HTMLSelectElement>("source"), cameraList = $<HTMLSelectElement>("camera"), speakers = $<HTMLSelectElement>("speakers");
let shared: MediaStream | undefined; // the screen that goes to the others instead of the camera
let used = "", muted = false, announce = () => {};
let camera: Camera | undefined, cameraRequest = 0, watchers: () => Link[] = () => [];
let av1 = false; void readsAv1().then(yes => { av1 = yes; });
const mySource = (): Source => ({ melody: used === "melody", muted, sharing: !!shared, av1 });
const deviceError = (e: any, device: string) => e?.name === "NotAllowedError" ? `The ${device} is not allowed. Allow it in the browser.`
  : e?.name === "NotFoundError" || e?.name === "OverconstrainedError" ? `This ${device} was not found.`
  : e?.name === "NotReadableError" ? `The ${device} is busy in another program.` : reason(e);

async function listDevices() {
  // Until access is allowed the browser gives no names, and the lists have nothing to offer.
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.label && !["", "default", "communications"].includes(d.deviceId));
  for (const [list, kind] of [[source, "audioinput"], [cameraList, "videoinput"], [speakers, "audiooutput"]] as const) {
    const chosen = list.value;
    for (const old of list.querySelectorAll("[data-device]")) old.remove();
    list.querySelector("[value='']")!.after(...devices.filter(d => d.kind === kind).map(d => { const o = new Option(d.label, d.deviceId); o.dataset.device = ""; return o; }));
    list.value = [...list.options].some(o => o.value === chosen) ? chosen : "";
    if (list === speakers && list.value !== chosen) await changeSpeakers(); // they were unplugged
  }
  $("output").hidden = !canChooseSpeakers || !speakers.querySelector("[data-device]");
}
let usedSpeakers = "";
async function changeSpeakers() {
  $("speakers-error").textContent = "";
  if (!sound || speakers.value === usedSpeakers) return; // before the call the choice only waits
  const wanted = speakers.value;
  try { await sound.setSpeakers(wanted); usedSpeakers = wanted; }
  catch (e) { $("speakers-error").textContent = `The sound did not move to this device: ${reason(e)}`; speakers.value = usedSpeakers; }
}
// Before the call: the browser asks for access, and the list gets the names of the devices. Nothing is recorded, the device is released at once.
async function askAccess(device: "microphone" | "camera") {
  const isCamera = device === "camera", list = isCamera ? cameraList : source;
  if (list.querySelector("[data-device]")) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia(isCamera ? { video: true } : { audio: true });
    for (const track of stream.getTracks()) track.stop();
    await listDevices();
  } catch (e) { $(isCamera ? "camera-error" : "source-error").textContent = deviceError(e, device); if (isCamera) list.value = "off"; }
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
  if (!myCard) { if (cameraList.value !== "off") await askAccess("camera"); return; } // the camera starts together with the room
  const mine = ++cameraRequest, screen = shared, wanted = cameraList.value;
  if (camera) { camera.stop(); camera = undefined; delete myCard.dataset.video; showMyPicture(); for (const link of watchers()) link.picture(myId, PICTURE_OFF); }
  if (!screen && wanted === "off") return;
  try {
    const opened = await openCamera(screen ?? wanted, directRoom, screen ? screenLimits : limits, myCard.querySelector("video")!,
      packet => { for (const link of watchers()) if (link.picture(myId, packet)) camera?.wholePicture(); },
      () => { if (mine === cameraRequest && screen) void share(undefined); else if (mine === cameraRequest) { cameraList.value = "off"; void changeCamera().then(() => { $("camera-error").textContent = "The camera was disconnected."; }); } });
    if (mine !== cameraRequest) return opened.stop();
    camera = opened; myCard.dataset.video = ""; showWays();
  } catch (e) {
    if (mine !== cameraRequest) return;
    if (screen) { await share(undefined); $("share-error").textContent = deviceError(e, "screen"); return; }
    cameraList.value = "off"; $("camera-error").textContent = deviceError(e, "camera");
  }
  await listDevices();
}
// Shows a screen to everyone instead of the camera. Without a screen the camera comes back.
async function share(screen: MediaStream | undefined) {
  for (const track of shared?.getTracks() ?? []) track.stop();
  shared = screen; sound.setScreen(screen);
  $("share-hint").textContent = !shared || shared.getAudioTracks().length ? "" : "The others see your screen but do not hear its sound. To send the sound, share again and turn it on in the window of the browser. Not every browser can do it.";
  $("share").textContent = shared ? "Stop sharing" : "Share screen"; $("share").setAttribute("aria-pressed", String(!!shared));
  showMySource(); announce();
  await changeCamera();
}
const shareButton = $<HTMLButtonElement>("share");
shareButton.hidden = !navigator.mediaDevices?.getDisplayMedia; // phones cannot do it
shareButton.onclick = async () => {
  $("share-error").textContent = "";
  if (shared) return share(undefined);
  shareButton.disabled = true; // while the browser asks what to show
  // The sound of the whole computer contains the voices of the others, who would hear themselves. Where the browser cannot leave out
  // what this page plays, only the sound of another tab is offered.
  const withoutUs = "restrictOwnAudio" in navigator.mediaDevices.getSupportedConstraints(), computer = withoutUs ? "include" : "exclude";
  const asItIs = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true };
  try { await share(await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: screenRate() }, audio: asItIs, systemAudio: computer, windowAudio: withoutUs ? "system" : "exclude" } as DisplayMediaStreamOptions)); }
  // The same error means "the member changed their mind", which needs no text, and "the system forbids it".
  catch (e: any) { if (e?.name !== "NotAllowedError" || /system/i.test(e.message)) $("share-error").textContent = deviceError(e, "screen"); }
  shareButton.disabled = false;
};
source.onchange = changeSource;
speakers.onchange = changeSpeakers;
cameraList.onchange = () => { if (!shared) return changeCamera(); }; // otherwise the choice waits until the sharing ends

// The settings below the lists. They work at once, also during a call, and are kept in this browser.
const processing: Processing = { noiseSuppression: true, echoCancellation: true, autoGainControl: true }, limits: Limits = { width: 0, fps: 0 }, screenLimits: Limits = { width: 0, fps: 0 }, QUALITY_KEY = "sound and picture";
const screenRate = () => ({ ideal: screenLimits.fps || 30 }); // how often the browser takes a picture of the screen
let highSound = false;
const checks = ["noise", "echo", "gain"].map(id => $<HTMLInputElement>(id)), choices = ["sound-quality", "picture-size", "picture-fps", "screen-size", "screen-fps"].map(id => $<HTMLSelectElement>(id));
function readQuality() {
  [processing.noiseSuppression, processing.echoCancellation, processing.autoGainControl] = checks.map(c => c.checked) as [boolean, boolean, boolean];
  highSound = choices[0]!.value === "high"; limits.width = Number(choices[1]!.value); limits.fps = Number(choices[2]!.value);
  screenLimits.width = Number(choices[3]!.value); screenLimits.fps = Number(choices[4]!.value);
}
try {
  const saved = JSON.parse(localStorage.getItem(QUALITY_KEY) ?? "{}");
  for (const c of checks) if (typeof saved[c.id] === "boolean") c.checked = saved[c.id];
  for (const c of choices) if ([...c.options].some(o => o.value === saved[c.id])) c.value = saved[c.id];
} catch { /* no storage, or not ours */ }
readQuality();
$("quality").onchange = e => {
  readQuality(); showWays();
  if (e.target === choices[4]) void shared?.getVideoTracks()[0]?.applyConstraints({ frameRate: screenRate() }).catch(() => {}); // then it stays as it was
  try { localStorage.setItem(QUALITY_KEY, JSON.stringify(Object.fromEntries([...checks.map(c => [c.id, c.checked]), ...choices.map(c => [c.id, c.value])]))); } catch { /* works for this visit only */ }
  if (checks.includes(e.target as HTMLInputElement) && source.value !== "melody") void changeSource(); // opens the microphone anew
};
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
  const mark = document.createElement("span"); mark.className = "muted"; mark.title = "Muted"; mark.setAttribute("role", "img"); mark.setAttribute("aria-label", "Muted");
  mark.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M6 11a6 6 0 0 0 12 0M12 17v4M4 3l16 18"/></svg>`;
  card.append(mark, avatar, picture, title, state, way, quality);
  $("members").append(card);
  return card;
}
// How loud each member is here, in percent. By name, because a member who enters again after a break gets another id.
// ponytail: two members with one name share the starting volume. Give members a lasting id if that matters.
const volumes = new Map<string, number>();
function makeVolume(name: string, player: Player) {
  const label = document.createElement("label"), text = document.createElement("span"), slider = document.createElement("input");
  label.className = "volume"; slider.type = "range"; slider.max = "200"; slider.step = "5"; slider.value = String(volumes.get(name) ?? 100);
  slider.setAttribute("aria-label", `Volume of ${name}`);
  const apply = () => { const percent = Number(slider.value); volumes.set(name, percent); player.setVolume(percent / 100); text.textContent = `Volume ${percent}%`; };
  slider.oninput = apply; apply();
  label.append(text, slider);
  return label;
}
function addMember(id: number, name: string, source: Source) {
  if (!Number.isInteger(id) || id === myId || members.has(id) || members.size >= MAX_MEMBERS) return;
  const card = makeCard(name), goOn = document.createElement("button");
  goOn.className = "go-on"; goOn.textContent = "Continue through Tor"; goOn.hidden = true; goOn.onclick = () => offers.get(id)?.();
  card.querySelector(".way")!.after(goOn);
  const canvas = card.querySelector("canvas")!, full = document.createElement("button");
  full.className = "full"; full.textContent = "Full screen"; full.hidden = !canvas.requestFullscreen;
  full.onclick = () => void (document.fullscreenElement ? document.exitFullscreen() : canvas.requestFullscreen()).catch(() => {});
  canvas.onclick = () => { if (card.hasAttribute("data-screen") && !full.hidden) full.click(); };
  canvas.after(full);
  const player = sound.createPlayer(); card.append(makeVolume(name, player));
  const screen = createScreen(canvas, player.delay, visible => { if (visible) card.dataset.video = ""; else delete card.dataset.video; });
  members.set(id, { id, name, ...source, direct: false, card, screen, player }); log(`${name} is in the room`);
  showWays();
}
function setSource(id: number, source: Source) {
  const member = members.get(id); if (!member) return;
  Object.assign(member, source); refresh(member);
}
function showMySource() {
  if (!myCard) return;
  myCard.toggleAttribute("data-muted", muted); myCard.toggleAttribute("data-screen", !!shared);
  myCard.querySelector(".state")!.textContent = muted ? "Muted, others do not hear you" : mySource().melody ? "Your melody, no voice" : "Your microphone";
}
const describe = (p?: { width: number; height: number; fps: number; kbps: number }) => p ? `${p.width}×${p.height} · ${p.fps} pictures/s · ${p.kbps} kbit/s` : "";
function showMyPicture() { myCard!.querySelector(".quality")!.textContent = describe(camera?.stats()); }
function removeMember(id: number) {
  const member = members.get(id); if (!member) return;
  member.player.stop(); member.screen.hide(); member.card.remove(); members.delete(id); log(`${member.name} left`);
  showWays();
}
function refresh(member: Member) {
  member.card.toggleAttribute("data-muted", member.muted); member.card.toggleAttribute("data-screen", member.sharing);
  member.card.querySelector(".quality")!.textContent = describe(member.screen.stats());
  member.card.querySelector(".way")!.textContent = member.direct ? wayName(member.id) : notes.get(member.id) ?? notes.get(myId) ?? (waitingIds.has(member.id) ? "Not connected yet" : "Through Tor");
  member.card.querySelector<HTMLElement>(".go-on")!.hidden = !offers.has(member.id);
  const state = member.card.querySelector<HTMLElement>(".state")!;
  const { bufferMs, breaks, silentMs } = member.player.stats();
  if (silentMs === Infinity) return;
  // Half of each round trip to the room, one packet, and what waits in the buffer.
  const way = ((roundTrips[member.id] ?? 0) + (roundTrips[myId] ?? 0)) / 2;
  const lost = silentMs > 5000;
  state.textContent = lost ? "No sound arrives…" : `${member.muted ? "Muted" : member.melody ? "Melody, no voice" : "Microphone"} · delay ${((way + 60 + bufferMs) / 1000).toFixed(1)} s · breaks ${breaks}`;
  state.dataset.tone = lost ? "bad" : "good";
}
// The parts of the delay, so that it is clear which one is to blame.
const heardBreaks = new Map<number, number>();
let mySize = "";
// Whether this side can connect directly. It asks the STUN servers, which see the IP address, so by itself it only runs for who chose
// a direct call.
let mySide: string[] = [], check = 0, checked: Check | undefined, checkedWith: RTCIceServer | undefined;
async function checkMySide(server?: RTCIceServer) {
  const mine = ++check; checked = undefined; checkedWith = server;
  showNow(mySide = ["Direct connection possible: checking…"]);
  const found = await checkDirect(server); if (mine === check) tellMySide(found);
}
// A failed call measures again, and the panel must not go on showing what was true before it.
function tellMySide(found?: Check) {
  if (!found) return;
  const text = tellCheck(checked = { own: checked?.own, ...found }, checkedWith), kind = (navigator as any).connection?.type; if (kind) text.push(`  your network: ${kind}`);
  check++; showNow(mySide = text); for (const line of text) log(line);
}
$("debug-direct").onclick = () => {
  if (!directRoom && !confirm("The STUN servers of Cloudflare, Google, Nextcloud and Telnyx, and your own one if you entered it, will see your IP address. Check now?")) return;
  try { void checkMySide(roomServer ?? readOwnServer()); } catch (e) { log(reason(e)); }
};
function showNumbers() {
  const text = [...mySide];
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
    const { codec, width, height, kbps } = camera.stats(), size = `${width}×${height}`;
    text.push(`My picture: ${size}, ${codec}, ${kbps} kbit/s, late by ${watchers().map(link => Math.round(Math.max(0, link.lag()))).join(", ") || "-"} ms`);
    if (size !== mySize) log(`My picture is now ${mySize = size}`);
  }
  showNow(text);
}
// During a call the display stays on: when a phone turns it off, the browser stops the page. The system takes the lock away while the tab is hidden.
let inCall = false, awake: WakeLockSentinel | undefined;
async function keepAwake(on: boolean) {
  inCall = on;
  try { if (!on) await awake?.release(); else if (!document.hidden) awake = await navigator.wakeLock?.request("screen"); } catch { /* the battery is low, or the browser cannot do it */ }
}
document.addEventListener("visibilitychange", () => { if (inCall) void keepAwake(true); });
let myCard: HTMLElement | undefined;
function showRoom(name: string, address: string) {
  status("");
  if (myCard) return;
  $("enter").hidden = $("about").hidden = true; $("room").hidden = false;
  $<HTMLInputElement>("invite").value = location.protocol === "file:" ? address : `${location.href.split("#")[0]}#${address}`;
  if (directRoom) $<HTMLInputElement>("invite").value += DIRECT_MARK;
  $("controls").before($("devices"));
  myCard = makeCard(name, true); showMySource(); void keepAwake(true);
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

// The member's own STUN or TURN server for direct rooms. It is not in the room link and not in the log. The creator's one is given
// through Tor to the guests who come in directly. They use it for this call and do not save it.
const ownFields = ["server", "server-login", "server-password"].map(id => $<HTMLInputElement>(id)), OWN_KEY = "own server";
const OWN_ADDRESS = /^(?:stun:|turns?:)(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/, TRANSPORT = /^(turns?:.*)\?transport=(?:udp|tcp)$/;
try { (JSON.parse(localStorage.getItem(OWN_KEY) ?? "[]") as unknown[]).slice(0, 3).forEach((value, i) => { ownFields[i]!.value = String(value); }); } catch { /* no storage, or not ours */ }
$<HTMLDetailsElement>("own-server").open = !!ownFields[0]!.value;
function checkServer(address: string, username: string, credential: string): RTCIceServer | undefined {
  if (!address) return;
  const urls = /^(stun|turns?):/.test(address) ? address : `turn:${address}`, found = OWN_ADDRESS.exec(urls.replace(TRANSPORT, "$1"));
  if (!found || found[1] && !(+found[1] > 0 && +found[1] < 65536)) throw new Error("Your own server: the address must look like turn:relay.example.com:3478.");
  if (!urls.startsWith("turn")) return { urls };
  if (!(username && credential)) throw new Error("Your own server: TURN needs a login and a password. For a STUN server write stun: before the address.");
  return { urls, username, credential };
}
function readOwnServer() {
  const server = checkServer(ownFields[0]!.value.trim().toLowerCase(), ownFields[1]!.value.trim(), ownFields[2]!.value);
  try { if (server) localStorage.setItem(OWN_KEY, JSON.stringify([server.urls, server.username ?? "", server.credential ?? ""])); else localStorage.removeItem(OWN_KEY); } catch { /* works for this visit only */ }
  return server;
}
// The guest's own TURN server comes first, then the TURN server of the room, the guest's own STUN server and the one of the room. What
// came from the room is checked like typed text.
function chooseServer(given: any): RTCIceServer | undefined {
  if (ownServer?.credential) return ownServer;
  try {
    const server = checkServer(String(given?.urls ?? ""), String(given?.username ?? ""), String(given?.credential ?? ""));
    if (server && (server.credential || !ownServer)) { log("The room gave its STUN or TURN server"); return server; }
  } catch { log("The room gave a STUN or TURN server with a wrong address, it is not used"); }
  return ownServer;
}

// The member's own way into the Tor network instead of Snowflake (see server/). The file page keeps it under the same name.
const bridgeField = $<HTMLInputElement>("bridge"), BRIDGE_KEY = "bridge";
let usedBridge: string | undefined;
try { bridgeField.value = localStorage.getItem(BRIDGE_KEY) ?? ""; } catch { /* no storage */ }
$<HTMLDetailsElement>("own-bridge").open = !!bridgeField.value;
function useBridge(): boolean {
  const typed = bridgeField.value.trim();
  if (typed !== usedBridge) {
    const url = typed && URL.canParse(typed) ? new URL(typed) : undefined;
    // A page opened over https may use an unprotected WebSocket only on this computer.
    if (typed && !(url?.protocol === "wss:" || url?.protocol === "ws:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("Your own bridge: the address must look like wss://bridge.example.com/tor.");
    setBridge(typed ? { kind: "relay", url: typed } : defaultBridge);
    usedBridge = typed;
    try { if (typed) localStorage.setItem(BRIDGE_KEY, typed); else localStorage.removeItem(BRIDGE_KEY); } catch { /* works for this visit only */ }
  }
  return !!typed;
}

const invited = location.hash.slice(1);
const code = $<HTMLInputElement>("code"), connection = $<HTMLSelectElement>("connection");
const lastPart = () => code.value.trim().split("#").pop()!;
const read = () => { const address = lastPart().replace(DIRECT_MARK, "").replace(/\.onion$/, ""); if (!ADDRESS.test(address)) throw new Error("This is not a room link."); return address; };
// A direct room shows the IP address, so the guest chooses before anything is connected.
code.oninput = () => { const direct = lastPart().endsWith(DIRECT_MARK); $("direct-choice").hidden = !direct; $("join").hidden = direct; };
const isInvited = ADDRESS.test(invited.replace(DIRECT_MARK, ""));
if (isInvited) {
  // A guest with a link only chooses the devices. Nothing connects before the click: Tor traffic must not start from an opened link.
  code.value = invited; $("opening").hidden = $("code-label").hidden = code.hidden = true;
  $("about").textContent = "You are invited to a call. Choose a microphone and a camera, then join.";
  $("join").className = "main"; $("join").textContent = "Join the call";
  void listDevices().then(() => askAccess("microphone")).catch(() => {});
}
$<HTMLDetailsElement>("advanced").open = !isInvited && !!(bridgeField.value || ownFields[0]!.value);
code.oninput(new Event("input"));
connection.onchange = () => { $("direct-hint").hidden = connection.value !== "direct"; };
connection.onchange(new Event("change"));

async function enter(run: (name: string) => Promise<void>) {
  const buttons = document.querySelectorAll<HTMLButtonElement>("#enter button");
  buttons.forEach(b => { b.disabled = true; });
  try {
    if (!sound) {
      const wanted = source.value;
      sound = await createSound(wanted, processing); used = wanted; sound.onLost = lostMicrophone;
      if (source.value !== wanted) await changeSource(); else await listDevices();
      await changeSpeakers();
    }
    await run(cleanName($<HTMLInputElement>("name").value));
  } catch (e: any) {
    status(sound ? reason(e) : deviceError(e, "microphone"));
    buttons.forEach(b => { b.disabled = false; });
  }
}
$("open").onclick = () => enter(async name => { directRoom = connection.value === "direct"; if (directRoom) void checkMySide(ownServer = readOwnServer()); await openRoom(name); });
const join = (direct: boolean) => enter(async name => { const address = read(); directRoom = direct; if (direct) void checkMySide(ownServer = readOwnServer()); await joinRoom(name, address); });
$("join").onclick = $("join-tor").onclick = () => join(false);
$("join-direct").onclick = () => join(true);
$("copy").onclick = async () => {
  const input = $<HTMLInputElement>("invite");
  try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand("copy"); }
  $("copy").textContent = "Copied"; setTimeout(() => { $("copy").textContent = "Copy"; }, 1500);
};
$("mute").onclick = () => {
  muted = sound.toggleMute(); showMySource(); announce();
  $("mute").textContent = muted ? "Unmute" : "Mute"; $("mute").setAttribute("aria-pressed", String(muted));
};
$("leave").onclick = () => { history.replaceState(null, "", location.href.split("#")[0]); location.reload(); };
