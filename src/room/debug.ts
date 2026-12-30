// The panel at the side: numbers of the moment above, events below. It never shows addresses, because people send its text to each other.
const MAX_LINES = 300;
const panel = document.getElementById("debug")!, now = document.getElementById("debug-now")!, events = document.getElementById("debug-log")!;
const button = document.getElementById("debug-toggle")!, copy = document.getElementById("debug-copy")!;

export const withoutAddresses = (text: string) => text
  .replace(/[a-z2-7]{56}(\.onion)?/g, "<room>")
  .replace(/\b\d{1,3}(\.(\d{1,3}|x)){3}(:\d+)?/g, "<address>")
  .replace(/\[?\b[0-9a-f]{0,4}(:[0-9a-f]{0,4}){3,}\]?(:\d+)?/gi, m => /^\d\d(:\d\d)+$/.test(m) ? m : "<address>");

let last = "", times = 1;
export function log(text: string) {
  const line = withoutAddresses(text).slice(0, 300);
  if (line === last && events.lastElementChild) { events.lastElementChild.querySelector("b")!.textContent = ` ×${++times}`; return; }
  last = line; times = 1;
  const row = document.createElement("div"); row.append(`${new Date().toTimeString().slice(0, 8)} ${line}`, document.createElement("b"));
  events.append(row); while (events.childElementCount > MAX_LINES) events.firstElementChild!.remove();
  follow();
}
// The numbers above grow and take room from the events, so the end is kept in sight after both, unless the reader scrolled up.
let atEnd = true;
events.onscroll = () => { atEnd = events.scrollHeight - events.scrollTop - events.clientHeight < 40; };
function follow() { if (atEnd) events.scrollTop = events.scrollHeight; }
export function showNow(lines: string[]) { now.textContent = withoutAddresses(lines.join("\n")); follow(); }

const show = (on: boolean) => { panel.hidden = !on; document.body.toggleAttribute("data-debug", on); button.setAttribute("aria-expanded", String(on)); };
button.onclick = () => show(panel.hidden);
copy.onclick = async () => {
  const text = `${navigator.userAgent}\n\n${now.textContent}\n\n${[...events.children].map(row => row.textContent).join("\n")}`;
  try { await navigator.clipboard.writeText(text); }
  catch { const area = document.createElement("textarea"); area.value = text; document.body.append(area); area.select(); document.execCommand("copy"); area.remove(); }
  copy.textContent = "Copied"; setTimeout(() => { copy.textContent = "Copy"; }, 1500);
};
addEventListener("error", e => log(`ERROR ${e.message}`));
addEventListener("unhandledrejection", e => log(`ERROR ${e.reason?.message ?? e.reason}`));
show(true);
