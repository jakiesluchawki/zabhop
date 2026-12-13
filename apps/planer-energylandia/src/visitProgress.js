// A WKWebView can lose its most recent localStorage mutation on immediate
// termination. Commit only the current visit's progress, never GPS or names.
// The previous synchronous storage remains readable, including in private mode.
const LAST = "last";
const STORE = "progress";
const DB = "pogodapark-visit-v1";
let connection;
let latest = null;

function open() {
  if (!connection) connection = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Zablokowany zapis wizyty"));
  });
  return connection;
}

async function transaction(record) {
  let timer;
  let tx;
  let expired = false;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          try { tx?.abort(); } catch { /* Already closed. */ }
          reject(new Error("Przekroczony czas zapisu wizyty"));
        }, 1800);
      }),
      open().then((db) => new Promise((resolve, reject) => {
        if (expired) return reject(new Error("Baza wizyty niedostępna"));
        tx = record ? db.transaction(STORE, "readwrite", { durability: "strict" })
          : db.transaction(STORE, "readonly");
        const store = tx.objectStore(STORE);
        const request = record ? store.put(record, LAST) : store.get(LAST);
        tx.oncomplete = () => resolve(record || request.result);
        tx.onabort = () => reject(tx.error);
      })),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function restoreProgress() {
  try { latest = await transaction(); } catch { latest = null; }
}

export function currentProgress(key) {
  if (latest?.key !== key || !Array.isArray(latest.completed)) return null;
  return latest;
}

export async function commitProgress(record) {
  latest = record;
  try {
    await transaction(record);
    return true;
  } catch {
    return false;
  }
}
