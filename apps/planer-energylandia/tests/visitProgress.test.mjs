import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

test("przy wyłączonej bazie start nadal działa i nie ma potwierdzenia zapisu", async () => {
  const { restoreProgress, currentProgress, commitProgress } = await import("../src/visitProgress.js?blocked");
  await restoreProgress();
  assert.equal(currentProgress("A"), null);
  assert.equal(await commitProgress({ key: "A", completed: ["one"] }), false);
  assert.deepEqual(currentProgress("A")?.completed, ["one"]);
  assert.equal(currentProgress("B"), null);
});

test("potwierdzenie dopiero po zakończeniu transakcji; zapis i ponowne odczytanie dotyczą tej samej grupy", async (t) => {
  let tx;
  let stored;
  const db = {
    transaction(storeName, mode, options) {
      assert.equal(storeName, "progress");
      if (mode === "readwrite") assert.equal(options.durability, "strict");
      tx = {
        objectStore() {
          return {
            put(record) { stored = record; return { result: "last" }; },
            get() { return { result: stored }; },
          };
        },
      };
      return tx;
    },
  };
  const original = globalThis.indexedDB;
  t.after(() => {
    if (original === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = original;
  });
  globalThis.indexedDB = {
    open() {
      const request = { result: db };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  const first = await import("../src/visitProgress.js?save");
  const record = { key: "A", completed: ["one"], day: { index: 1 } };
  let confirmed = false;
  const saving = first.commitProgress(record).then((result) => { confirmed = result; });
  await setImmediate();
  assert.equal(confirmed, false);
  tx.oncomplete();
  await saving;
  assert.equal(confirmed, true);
  const second = await import("../src/visitProgress.js?resume");
  const loading = second.restoreProgress();
  await setImmediate();
  tx.oncomplete();
  await loading;
  assert.deepEqual(second.currentProgress("A"), record);
  assert.equal(second.currentProgress("B"), null);
});
