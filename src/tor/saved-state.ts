// What tor keeps between visits: entry guards, circuit build times and the network directory. No .onion keys here.
const NAME = "tor-wasm";
const FILES = ["state", "cached-certs", "cached-microdesc-consensus", "cached-microdescs", "cached-microdescs.new"];

function store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    request.onsuccess = () => resolve(request.result.transaction("files", mode).objectStore("files"));
    request.onerror = () => reject(request.error);
  });
}

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

// Only one tab writes and the others read, or they would spoil the state for each other.
const isOwner = new Promise<boolean>((resolve) => {
  if (!navigator.locks) return resolve(false);
  navigator.locks
    .request(NAME, { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      return lock && new Promise(() => {}); // held while the tab is open
    })
    .catch(() => resolve(false));
});

// Every bridge has its own guards and its own state. Returns what was found.
export async function loadFiles(FS: any, dir: string, bridge: string): Promise<string[]> {
  const found: string[] = [];
  try {
    for (const file of FILES) {
      const saved = await done((await store("readonly")).get(`${bridge} ${file}`));
      if (!saved) continue;
      FS.writeFile(`${dir}/${file}`, saved);
      found.push(file);
    }
  } catch { /* no storage: start with a clean state */ }
  return found;
}

export function keepFiles(FS: any, dir: string, bridge: string, seconds: number) {
  const times = new Map<string, number>();
  const save = async () => {
    try {
      if (!(await isOwner)) return;
      for (const file of FILES) {
        const path = `${dir}/${file}`;
        const exists = FS.analyzePath(path).exists;
        const time = exists ? Number(FS.stat(path).mtime) : 0;
        if (times.get(file) === time) continue;
        const files = await store("readwrite");
        const key = `${bridge} ${file}`;
        await done<any>(exists ? files.put(FS.readFile(path), key) : files.delete(key));
        times.set(file, time);
      }
    } catch { /* work without saving */ }
  };
  void save();
  setInterval(save, seconds * 1000);
}
