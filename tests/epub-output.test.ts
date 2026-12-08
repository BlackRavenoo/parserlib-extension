import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { generateEpub } from "../src/export/epub-output";
import { setGlobal } from "./helpers/globals";

test("writes identical ZIP bytes to OPFS in blocks and returns a file for download", async (t) => {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip");
  zip.file("OEBPS/image.jpg", new Uint8Array(2_500_000).fill(42));
  const expected = await zip.generateAsync({ type: "uint8array" });
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let writing = false;
  let closed = false;
  let name = "";
  const getFileHandle = t.mock.fn(async (fileName: string) => {
    name = fileName;
    return {
      createWritable: async () => ({
        async write(bytes: Uint8Array<ArrayBuffer>) {
          assert.equal(writing, false);
          writing = true;
          await Promise.resolve();
          parts.push(bytes.slice());
          writing = false;
        },
        async close() { closed = true; },
      }),
      async getFile() {
        assert.equal(closed, true);
        return new File(parts, name);
      },
    };
  });
  const removeEntry = t.mock.fn(async (_name: string) => {});
  setGlobal(t, "navigator", {
    locks: navigator.locks,
    storage: { getDirectory: async () => ({ getFileHandle, removeEntry, async *values() {} }) },
  });
  const register = t.mock.fn((_cleanup: () => Promise<void>) => {});
  const accumulate = t.mock.method(zip, "generateAsync");

  const blob = await generateEpub(zip, register);
  assert.equal(blob.type, "application/epub+zip");
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), expected);
  assert.deepEqual(parts.map(({ length }) => length), [1024 ** 2, 1024 ** 2, expected.length - 2 * 1024 ** 2]);
  assert.equal(accumulate.mock.callCount(), 0);
  assert.deepEqual(getFileHandle.mock.calls[0]?.arguments, [name, { create: true }]);
  assert.equal(removeEntry.mock.callCount(), 0);
  await register.mock.calls[0]!.arguments[0]();
  assert.deepEqual(removeEntry.mock.calls[0]?.arguments, [name]);
});

test("aborts a failed OPFS write and removes the partial file without rebuilding in memory", async (t) => {
  const zip = new JSZip();
  zip.file("OEBPS/image.jpg", new Uint8Array(3_000_000));
  const failure = new DOMException("Квота хранилища исчерпана.", "QuotaExceededError");
  const abort = t.mock.fn(async () => {});
  const removeEntry = t.mock.fn(async () => {});
  const root = {
    getFileHandle: async () => ({
      createWritable: async () => ({ abort, write: async () => { throw failure; } }),
    }),
    removeEntry,
    async *values() {},
  };
  setGlobal(t, "navigator", { locks: navigator.locks, storage: { getDirectory: async () => root } });
  const register = t.mock.fn();
  const accumulate = t.mock.method(zip, "generateAsync");

  await assert.rejects(generateEpub(zip, register), (error) => error === failure);
  assert.equal(abort.mock.callCount(), 1);
  assert.equal(removeEntry.mock.callCount(), 1);
  assert.equal(register.mock.callCount(), 0);
  assert.equal(accumulate.mock.callCount(), 0);
});

test("falls back to a normal Blob when access to OPFS is blocked", async (t) => {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip");
  setGlobal(t, "navigator", {
    locks: navigator.locks,
    storage: { getDirectory: async () => { throw new DOMException("OPFS", "SecurityError"); } },
  });
  t.mock.method(console, "warn", () => {});
  const register = t.mock.fn();

  const blob = await generateEpub(zip, register);
  assert.equal(blob.type, "application/epub+zip");
  assert.ok(blob.size > 0);
  assert.equal(register.mock.callCount(), 0);
});
