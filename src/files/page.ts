import { connectTor, defaultBridge, setBridge } from "../tor/client.ts";
import { fetchFile, parseLink, type Sink } from "./fetch-file.ts";
import type { Observer, OnDownload } from "./serve-file.ts";
import { shareFile } from "./share-file.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const started = () => Math.round((performance.now() - t0) / 1000);
let t0 = 0;
const log = (text: string) => {
  $("log").textContent += `${String(started()).padStart(4)} s  ${text}\n`;
  $("log").scrollTop = $("log").scrollHeight;
};

// Snowflake by default. The address of your own bridge is remembered in this browser.
const bridgeUrl = $<HTMLInputElement>("bridgeurl");
const ownBridge = $<HTMLInputElement>("own");
try {
  bridgeUrl.value = localStorage.getItem("bridge") ?? "";
} catch {
  /* no storage */
}
ownBridge.checked = bridgeUrl.value !== "";
const showBridge = () => {
  bridgeUrl.disabled = !ownBridge.checked;
  bridgeUrl.required = ownBridge.checked;
};
$("bridge").onchange = showBridge;
showBridge();

async function connect() {
  const own = ownBridge.checked ? bridgeUrl.value.trim() : "";
  const settings = $<HTMLFieldSetElement>("bridge");
  if (!settings.disabled) {
    setBridge(ownBridge.checked ? { kind: "relay", url: own } : defaultBridge);
    try {
      localStorage.setItem("bridge", own);
    } catch {
      /* no storage */
    }
    settings.disabled = true;
  }
  try {
    return await connectTor(log);
  } catch (error) {
    settings.disabled = false;
    showBridge();
    throw error;
  }
}
let share: { stop(): Promise<void> } | undefined;

$<HTMLFormElement>("form").onsubmit = async (event) => {
  event.preventDefault();
  const file = $<HTMLInputElement>("file").files?.[0];
  if (!file) return;
  t0 = performance.now();
  $<HTMLButtonElement>("go").disabled = true;
  $("status").textContent = "Connecting to Tor. The first time takes longer: the network directory is downloaded.";
  try {
    await connect();
    $("status").textContent = "Tor is connected, creating the address…";
    await share?.stop();
    const result = await shareFile(file, log, showDownload(file.size));
    share = result;
    $("status").textContent = `Ready in ${started()} s. Send the link and keep this tab open.`;
    $<HTMLInputElement>("url").value = result.url;
    $("downloads").replaceChildren();
    $("sent").hidden = false;
    $("result").hidden = false;
  } catch (error) {
    log(String(error));
    $("status").textContent = "It did not work. The reason is in the log below.";
  } finally {
    $<HTMLButtonElement>("go").disabled = false;
  }
};
$("copy").onclick = async () => {
  $<HTMLInputElement>("url").select();
  await navigator.clipboard?.writeText($<HTMLInputElement>("url").value).catch(() => undefined);
};
async function openSink(name: string): Promise<{ sink: Sink; finish(ok: boolean): Promise<void> }> {
  const picker = (window as any).showSaveFilePicker;
  if (picker) {
    const handle = await picker.call(window, { suggestedName: name });
    const file = await handle.createWritable();
    const sink: Sink = { write: (data, position) => file.write({ type: "write", position, data }) };
    return { sink, finish: (ok) => (ok ? file.close() : file.abort()) };
  }
  const parts: { at: number; chunk: Uint8Array<ArrayBuffer> }[] = [];
  return {
    sink: { write: async (chunk, at) => void parts.push({ at, chunk }) },
    async finish(ok) {
      if (!ok) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob(parts.sort((a, b) => a.at - b.at).map((p) => p.chunk)));
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    },
  };
}

$<HTMLFormElement>("get").onsubmit = async (event) => {
  event.preventDefault();
  t0 ||= performance.now();
  const status = $("getstatus");
  let output: Awaited<ReturnType<typeof openSink>> | undefined;
  let view: Observer | undefined;
  try {
    const link = parseLink($<HTMLInputElement>("link").value);
    output = await openSink(link.name); // right after the click, or the browser does not show the dialog
    $<HTMLButtonElement>("getgo").disabled = true;
    status.textContent = "Connecting to Tor…";
    let last = 0;
    await fetchFile(
      async (lane) => (await connect()).open(link.onion, 80, lane),
      link,
      output.sink,
      (done, size) => {
        view ??= showCard(0, size, size, "gets");
        view.sent(done - last);
        last = done;
        status.textContent = `Downloading “${link.name}”`;
      },
    );
    await output.finish(true);
    view?.end(true);
    status.textContent = `Done: “${link.name}”`;
  } catch (error) {
    await output?.finish(false).catch(() => undefined);
    view?.end(false);
    status.textContent = `It did not work: ${error instanceof Error ? error.message : error}`;
  } finally {
    $<HTMLButtonElement>("getgo").disabled = false;
  }
};

// a link may come in the address of the page after #
if (location.hash.startsWith("#http")) {
  $<HTMLInputElement>("link").value = location.hash.slice(1);
}

if (typeof WebAssembly === "undefined") {
  $("status").textContent = "WebAssembly is off. In Tor Browser the security level must be “Standard”.";
  $<HTMLButtonElement>("go").disabled = true;
}

const mb = (bytes: number) => (bytes / 1048576).toLocaleString("en", { maximumFractionDigits: 1 });
const amount = (bytes: number) => (bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${mb(bytes)} MB`);
function time(seconds: number) {
  const s = Math.round(seconds);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

function showDownload(size: number): OnDownload {
  const groups = new Map<string, { card: Observer; open: number; left: number; timer?: number }>();
  return (from, to, id) => {
    if (!id) return showCard(from, to, size, "downloads");
    let group = groups.get(id);
    if (!group) groups.set(id, (group = { card: showCard(0, size, size, "downloads"), open: 0, left: size }));
    const { card } = group;
    group.open++;
    clearTimeout(group.timer);
    return {
      sent(bytes) {
        group.left -= bytes;
        card.sent(bytes);
      },
      end() {
        group.open--;
        if (group.open > 0) return;
        // there are pauses between parts, so only a long silence counts as a break
        group.timer = window.setTimeout(
          () => {
            groups.delete(id);
            card.end(group.left <= 0);
          },
          group.left <= 0 ? 0 : 60_000,
        );
      },
    };
  };
}

let cards = 0;
function showCard(from: number, to: number, size: number, listId: string): Observer {
  const number = ++cards;
  const start = performance.now();
  const total = to - from;
  let sent = 0;
  let points = [{ at: start, sent: 0 }];

  const card = document.createElement("section");
  const title = document.createElement("strong");
  const speed = document.createElement("div");
  const bar = document.createElement("progress");
  const details = document.createElement("div");
  title.textContent = `Download ${number}` + (from > 0 ? `, continued from ${mb(from)} MB` : "");
  speed.className = "speed";
  bar.max = size;
  bar.setAttribute("aria-label", title.textContent);
  card.append(title, speed, bar, details);
  if (listId === "downloads") $("sent").hidden = true;
  $(listId).prepend(card);

  const seconds = () => Math.max((performance.now() - start) / 1000, 0.001);
  const draw = () => {
    const now = performance.now();
    points.push({ at: now, sent });
    // the current speed is taken over the last three seconds
    while (points.length > 2 && now - points[1]!.at > 3000) points.shift();
    const first = points[0]!;
    const current = ((sent - first.sent) / Math.max(now - first.at, 1)) * 1000;
    const average = sent / seconds();
    speed.textContent = `${mb(current)} MB/s`;
    bar.value = from + sent;
    details.textContent =
      `${mb(from + sent)} of ${mb(size)} MB · average ${mb(average)} MB/s · ${time(seconds())} passed` +
      (average > 0 ? ` · ${time((total - sent) / average)} left` : "");
  };
  draw();
  const timer = setInterval(draw, 500);

  return {
    sent: (bytes) => void (sent += bytes),
    end(complete) {
      clearInterval(timer);
      const average = sent / seconds();
      const result =
        `${complete ? "sent" : "stopped at"} ${amount(sent)} in ${time(seconds())}` +
        (seconds() < 1 ? "" : `, average ${mb(average)} MB/s (${Math.round((average * 8) / 1e6)} Mbit/s)`);
      speed.textContent = !complete ? "Stopped" : seconds() < 1 ? "Done" : `${mb(average)} MB/s on average`;
      bar.value = from + sent;
      details.textContent = result;
      log(`Download ${number}: ${result}`);
    },
  };
}
