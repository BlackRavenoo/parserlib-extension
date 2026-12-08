import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { ext } from "../src/lib/browser";
import { cleanupOrphanedEpubs, openTemporaryEpub } from "../src/lib/epub-temp";
import { setGlobal } from "./helpers/globals";

const ORPHAN = "parserlib-export-376efeb9-70df-4000-81d0-06e1a3a0585d.epub";
const DIRECTORY = "parserlib-export-376efeb9-70df-4000-81d0-06e1a3a0585e.epub";
const OTHER_FILE = "parserlib-export-note.epub";

function setup(t: TestContext) {
  const files = new Map<string, "directory" | "file">([[ORPHAN, "file"], [DIRECTORY, "directory"], [OTHER_FILE, "file"]]);
  const close = t.mock.fn(async () => {});
  const abort = t.mock.fn(async () => {});
  const root = {
    async *values() {
      for (const [name, kind] of [...files]) yield { name, kind };
    },
    async getFileHandle(name: string) {
      files.set(name, "file");
      return {
        createWritable: async () => ({ close, abort }),
        getFile: async () => new File(["EPUB"], name),
      };
    },
    removeEntry: t.mock.fn(async (name: string) => {
      if (!files.delete(name)) throw new DOMException("Файл уже удалён.", "NotFoundError");
    }),
  };
  setGlobal(t, "navigator", { locks: navigator.locks, storage: { getDirectory: async () => root } });
  setGlobal(t, "chrome", { runtime: { getURL: (path: string) => `moz-extension://test${path}` } });
  const search = t.mock.method(ext.downloads, "search", async () => []);
  return { files, close, abort, root, search };
}

test("startup removes abandoned EPUBs and preserves files locked by another export even after finish", async (t) => {
  const { files, close, abort, root } = setup(t);
  const output = await openTemporaryEpub();
  assert.ok(output);
  assert.equal(files.has(ORPHAN), false);
  const active = [...files.keys()].find((name) => name !== DIRECTORY && name !== OTHER_FILE);
  assert.ok(active);

  try {
    files.set(ORPHAN, "file");
    await output.finish();
    await Promise.all([cleanupOrphanedEpubs(), cleanupOrphanedEpubs()]);
    assert.deepEqual([...files.keys()], [DIRECTORY, OTHER_FILE, active]);
    assert.equal(close.mock.callCount(), 1);
  } finally {
    await output.cleanup();
  }
  assert.equal(abort.mock.callCount(), 0);
  assert.deepEqual([...files.keys()], [DIRECTORY, OTHER_FILE]);
  assert.equal(root.removeEntry.mock.calls.filter(({ arguments: [name] }) => name === active).length, 1);
  assert.equal(await navigator.locks.request(active, { ifAvailable: true }, (lock) => !!lock), true);
});

test("orphan cleanup defers removal while the browser is saving an extension blob", async (t) => {
  const { files, search } = setup(t);
  search.mock.mockImplementation(async () => [{ id: 8 } as chrome.downloads.DownloadItem]);
  await cleanupOrphanedEpubs();
  assert.equal(files.has(ORPHAN), true);
  assert.deepEqual(search.mock.calls[0]?.arguments, [{ state: "in_progress", urlRegex: "^blob:moz-extension://test/", limit: 1 }]);

  search.mock.mockImplementation(async () => []);
  await cleanupOrphanedEpubs();
  assert.equal(files.has(ORPHAN), false);
});

test("OPFS is left untouched when safe cross-tab locking is unavailable", async (t) => {
  const getDirectory = t.mock.fn();
  setGlobal(t, "navigator", { storage: { getDirectory } });
  await cleanupOrphanedEpubs();
  assert.equal(await openTemporaryEpub(), undefined);
  assert.equal(getDirectory.mock.callCount(), 0);
});
