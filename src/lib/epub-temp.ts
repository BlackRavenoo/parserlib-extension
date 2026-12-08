import { ext } from "./browser";

const EPUB_MIME = "application/epub+zip";
const TEMP_EPUB_NAME = /^parserlib-export-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.epub$/;

interface TemporaryEpub {
  writer: FileSystemWritableFileStream;
  finish(): Promise<Blob>;
  cleanup(): Promise<void>;
}

function storageBlocked(error: unknown): boolean {
  return error instanceof DOMException && ["NotSupportedError", "NotAllowedError", "SecurityError"].includes(error.name);
}

async function getTempStorage(): Promise<{ root: FileSystemDirectoryHandle; locks: LockManager } | undefined> {
  const { storage, locks } = globalThis.navigator ?? {};
  if (typeof storage?.getDirectory !== "function" || typeof locks?.request !== "function") return;
  return { root: await storage.getDirectory(), locks };
}

async function removeTempFile(root: FileSystemDirectoryHandle, name: string): Promise<void> {
  try {
    await root.removeEntry(name);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return;
    console.warn("[parserlib] временный EPUB не удалён", error);
  }
}

async function removeOrphans(root: FileSystemDirectoryHandle, locks: LockManager): Promise<void> {
  try {
    for await (const entry of root.values()) {
      if (entry.kind !== "file" || !TEMP_EPUB_NAME.test(entry.name)) continue;
      await locks.request(entry.name, { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        const saving = await ext.downloads.search({
          state: "in_progress",
          urlRegex: `^blob:${chrome.runtime.getURL("/")}`,
          limit: 1,
        });
        if (saving.length === 0) await removeTempFile(root, entry.name);
      });
    }
  } catch (error) {
    if (!storageBlocked(error)) console.warn("[parserlib] не удалось очистить временные EPUB", error);
  }
}

export async function cleanupOrphanedEpubs(): Promise<void> {
  try {
    const storage = await getTempStorage();
    if (storage) await removeOrphans(storage.root, storage.locks);
  } catch (error) {
    if (!storageBlocked(error)) console.warn("[parserlib] не удалось открыть хранилище временных EPUB", error);
  }
}

export async function openTemporaryEpub(): Promise<TemporaryEpub | undefined> {
  try {
    const storage = await getTempStorage();
    if (!storage) return;
    const { root, locks } = storage;
    await removeOrphans(root, locks);

    const name = `parserlib-export-${crypto.randomUUID()}.epub`;
    return await new Promise<TemporaryEpub | undefined>((resolve, reject) => {
      const request = locks.request(name, async () => {
        const handle = await root.getFileHandle(name, { create: true });
        let writer: FileSystemWritableFileStream | undefined;
        try {
          writer = await handle.createWritable?.();
        } finally {
          if (!writer) await removeTempFile(root, name);
        }
        if (!writer) return;

        const output = writer;
        let closed = false;
        await new Promise<void>((release) => {
          resolve({
            writer: output,
            async finish() {
              await output.close();
              closed = true;
              const file = await handle.getFile();
              return file.type === EPUB_MIME ? file : file.slice(0, file.size, EPUB_MIME);
            },
            async cleanup() {
              try {
                if (!closed) await output.abort().catch(() => {});
                await removeTempFile(root, name);
              } finally {
                release();
              }
              await request;
            },
          });
        });
      });
      void request.then(() => resolve(undefined), reject);
    });
  } catch (error) {
    if (!storageBlocked(error)) throw error;
    console.warn("[parserlib] файловое хранилище недоступно, EPUB собирается в памяти", error);
  }
}
