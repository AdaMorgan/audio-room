import { connectTor } from "../tor/client.ts";
import { filePath, serveFile, type OnDownload } from "./serve-file.ts";

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export async function shareFile(
  file: File,
  onLog: (text: string) => void,
  onDownload?: OnDownload,
  seed = crypto.getRandomValues(new Uint8Array(32)),
) {
  const client = await connectTor(onLog);
  const service = client.host(seed, 80);
  const token = hex(crypto.getRandomValues(new Uint8Array(16)));

  void (async () => {
    for (let stream; (stream = await service.accept()); ) {
      serveFile(stream, file, token, onDownload).catch((e) => onLog(`The transfer stopped: ${e?.message ?? e}`));
    }
  })().catch((e) => onLog(`No longer accepting connections: ${e}`));

  try {
    await new Promise<void>((resolve, reject) => {
      service.onStatus((state, reachable) => {
        onLog(`.onion address: ${state}`);
        if (reachable) resolve();
      });
      setTimeout(() => reject(new Error("The address was not published in 7 minutes")), 420_000);
    });
  } catch (error) {
    service.close();
    throw error;
  }
  return { url: `http://${service.address}${filePath(token, file)}`, stop: async () => service.close() };
}
