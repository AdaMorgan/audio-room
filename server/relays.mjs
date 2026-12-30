// The list of Tor relays that the bridge may connect to. Updated every hour.
import net from "node:net";

// Directory authorities: the same addresses that are built into tor.
const AUTHORITIES = [
  "204.13.164.118:80", "193.23.244.244:80", "45.66.35.11:80", "216.218.219.41:80",
  "131.188.40.189:80", "199.58.81.140:80", "171.25.193.9:443", "128.31.0.39:9231", "217.196.147.77:80",
];

export function parseConsensus(text, allowLocal = false) {
  const relays = new Set();
  for (const line of text.split("\n")) {
    const f = line.split(" ");
    // r name identity date time address port DirPort | a [ipv6]:port
    const address = f[0] === "r" ? `${f[5]}:${f[6]}` : f[0] === "a" ? f[1] : null;
    if (address && (allowLocal || isPublic(address))) relays.add(address);
  }
  return relays;
}

const local = new net.BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]]) local.addSubnet(ip, bits, "ipv4");

function isPublic(address) {
  const ip = address.slice(0, address.lastIndexOf(":")).replace(/^\[|\]$/g, "");
  if (net.isIPv4(ip)) return !local.check(ip, "ipv4");
  return net.isIPv6(ip) && /^[23]/.test(ip); // public IPv6 addresses start with 2 or 3
}

export async function relayList({ authorities = AUTHORITIES, allowLocal = false, fallback = [] } = {}) {
  let relays = new Set(fallback);
  const update = async () => {
    for (const authority of [...authorities].sort(() => Math.random() - 0.5)) {
      try {
        const url = `http://${authority}/tor/status-vote/current/consensus-microdesc`;
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) continue;
        const found = parseConsensus(await response.text(), allowLocal);
        if (found.size === 0) continue;
        relays = new Set([...fallback, ...found]);
        return console.log(`Tor directory: ${found.size} addresses`);
      } catch { /* the next authority */ }
    }
    console.error("The Tor directories cannot be reached from this computer, trying again in a minute");
    setTimeout(update, 60_000).unref();
  };
  await update();
  setInterval(update, 3600_000).unref();
  return (address) => relays.has(address);
}
