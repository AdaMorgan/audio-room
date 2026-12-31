import { EncapsulationDecoder, encodeEncapsulatedData } from "tor-ts/packages/snowflake/src/encapsulation.ts";
import { MinimalKcpSession } from "tor-ts/packages/snowflake/src/kcp/session.ts";
import { SmuxSession } from "tor-ts/packages/snowflake/src/smux/session.ts";
import { buildTurbotunnelPreamble, newClientId } from "tor-ts/packages/snowflake/src/turbotunnel.ts";

const SILENCE = 25_000; // the bridge speaks every 10 seconds, only a dead connection is silent for longer
const GIVE_UP = 60_000; // how long to try to reconnect before the session is closed
// The bridge sends a packet again when its answer is late, but over a WebSocket packets are only late, never lost: a third of all the
// traffic were such copies. An answer that carries an earlier time makes the bridge wait longer, and the copies are gone. The price:
// what is really lost while the WebSocket is being replaced comes so much later.
const PATIENCE = 1500;
const ANSWER = 82; // KCP: the type of a packet is in byte 4, the time of the packet that it answers in bytes 8 to 11

export function connectSnowflake(url: string, onLog: (text: string) => void) {
  return async (_address: string) => {
    // The bridge knows a session by its clientId, so the session outlives a replaced WebSocket.
    const clientId = newClientId();
    const conv = crypto.getRandomValues(new Uint32Array(1))[0]!;
    // A WebSocket loses nothing by itself: repeats are only needed after a break.
    const kcp = new MinimalKcpSession({ conv, rtoInitial: 1500, rtoMax: 5000 });
    let ws: WebSocket | undefined;
    let ended = false;
    let heardAt = Date.now();

    const dial = () =>
      new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(url);
        const decoder = new EncapsulationDecoder();
        const timer = setTimeout(() => fail("no answer"), 15_000);
        const fail = (reason: string) => {
          clearTimeout(timer);
          socket.close();
          reject(new Error(`Snowflake is unavailable: ${reason}`));
          if (ws === socket) {
            ws = undefined;
            void redial();
          }
        };
        socket.binaryType = "arraybuffer";
        socket.onopen = () => {
          clearTimeout(timer);
          if (ended) return socket.close();
          socket.send(buildTurbotunnelPreamble(clientId) as Uint8Array<ArrayBuffer>);
          heardAt = Date.now();
          ws = socket;
          resolve();
        };
        socket.onmessage = (event) => {
          if (ws !== socket) return;
          heardAt = Date.now();
          try {
            decoder.push(new Uint8Array(event.data));
            for (let packet; (packet = decoder.popData()); ) kcp.inputPacket(packet);
          } catch (error) {
            end(String(error));
          }
        };
        socket.onclose = (event) => fail(event.reason || `code ${event.code}`);
      });

    const redial = async () => {
      onLog("The connection to Snowflake broke, connecting again");
      const since = Date.now();
      for (let pause = 500; !ended; pause = Math.min(pause * 2, 8000)) {
        try {
          return await dial();
        } catch (error) {
          if (Date.now() - since > GIVE_UP) return end(String(error));
          await new Promise((resolve) => setTimeout(resolve, pause));
        }
      }
    };

    const end = (reason?: string) => {
      if (ended) return;
      ended = true;
      clearInterval(watchdog);
      smux.close(reason ? new Error(reason) : undefined);
      kcp.close();
      const socket = ws;
      ws = undefined;
      socket?.close();
    };

    const smux = new SmuxSession(
      { readExactly: (n) => kcp.readExactly(n), write: (data) => kcp.write(data) },
      { isClient: true, keepAliveTimeoutMs: 2 * GIVE_UP },
    );
    smux.on("close", () => end("the bridge closed the session"));
    kcp.onError((error) => end(error.message));
    kcp.attachSink((packet) => {
      if (packet[4] === ANSWER) {
        const view = new DataView(packet.buffer, packet.byteOffset);
        view.setUint32(8, view.getUint32(8, true) - PATIENCE, true);
      }
      // Packets are lost while the WebSocket is being replaced: KCP sends them again.
      if (ws?.readyState === WebSocket.OPEN) ws.send(encodeEncapsulatedData(packet) as Uint8Array<ArrayBuffer>);
    });
    const watchdog = setInterval(() => {
      if (!ws || Date.now() - heardAt < SILENCE) return;
      const silent = ws;
      ws = undefined;
      silent.close();
      void redial();
    }, 5000);

    try {
      await dial();
      kcp.startAutoFlush();
    } catch (error) {
      onLog(String(error));
      end(String(error));
      throw error;
    }
    const stream = await smux.openStream();

    const readable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          controller.enqueue(await stream.readSome(64 * 1024));
        } catch {
          controller.close();
          end();
        }
      },
      cancel: () => end(),
    });
    const writable = new WritableStream<Uint8Array>({ write: (chunk) => stream.write(chunk.slice()) });
    return { readable, writable, close: () => end() };
  };
}
