// The two Snowflake bridges of the Tor Project. The second one is for networks that block the first.
export type PublicBridge = { url: string; fingerprint: string };
export const PUBLIC_BRIDGES: PublicBridge[] = [
  { url: "wss://snowflake.torproject.net/", fingerprint: "2B280B23E1107BB62ABFC40DDCC8824814F80A72" },
  { url: "wss://02.snowflake.torproject.net/", fingerprint: "8838024498816A039FCBBAB14E6F40A0843051FA" },
];

const opens = (url: string, ms: number) =>
  new Promise<boolean>((resolve) => {
    const socket = new WebSocket(url);
    const done = (yes: boolean) => {
      clearTimeout(timer);
      socket.close();
      resolve(yes);
    };
    const timer = setTimeout(() => done(false), ms);
    socket.onopen = () => done(true);
    socket.onerror = () => done(false);
  });

// The first bridge that lets a connection open. When none does, the first one, and connecting to it tells what is wrong.
// ponytail: a network that lets the connection open and stops it later is not noticed. Then tor would have to start again.
export async function reachable(bridges: PublicBridge[], onLog: (text: string) => void, ms = 6000): Promise<PublicBridge> {
  for (const [i, bridge] of bridges.entries()) {
    if (await opens(bridge.url, ms)) {
      if (i) onLog(`Snowflake bridge ${i + 1} answers, using it`);
      return bridge;
    }
    onLog(`Snowflake bridge ${i + 1} does not answer, your network may block it`);
  }
  return bridges[0]!;
}
