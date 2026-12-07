import type JSZip from "jszip";
import type { RegisterExportCleanup } from "./types";

const EPUB_MIME = "application/epub+zip";
const BLOCK_BYTES = 1024 ** 2;

async function writeZip(zip: JSZip, file: FileSystemWritableFileStream): Promise<void> {
  const zipStream = zip.generateInternalStream({ type: "uint8array" });
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      zipStream.on("data", (bytes) => {
        if (cancelled) {
          zipStream.pause();
          return;
        }
        controller.enqueue(bytes);
        if ((controller.desiredSize ?? 0) <= 0) zipStream.pause();
      }).on("end", () => {
        if (!cancelled) controller.close();
      }).on("error", (error) => {
        if (!cancelled) controller.error(error);
      });
    },
    pull() { zipStream.resume(); },
    cancel() {
      cancelled = true;
      zipStream.pause();
    },
  }, new ByteLengthQueuingStrategy({ highWaterMark: BLOCK_BYTES }));

  const buffer = new Uint8Array(BLOCK_BYTES);
  let used = 0;
  async function flush(): Promise<void> {
    if (used === 0) return;
    await file.write(buffer.subarray(0, used));
    used = 0;
  }

  await source.pipeTo(new WritableStream<Uint8Array>({
    async write(bytes) {
      for (let offset = 0; offset < bytes.length;) {
        const count = Math.min(bytes.length - offset, buffer.length - used);
        buffer.set(bytes.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (used === buffer.length) await flush();
      }
    },
    close: flush,
  }));
}

export async function openTemporaryEpub(): Promise<{
  writer: FileSystemWritableFileStream;
  finish(): Promise<Blob>;
  cleanup(): Promise<void>;
} | undefined> {
  const storage = globalThis.navigator?.storage;
  if (typeof storage?.getDirectory !== "function") return;

  const name = `parserlib-export-${crypto.randomUUID()}.epub`;
  let remove: (() => Promise<void>) | undefined;
  try {
    const root = await storage.getDirectory();
    const handle = await root.getFileHandle(name, { create: true });
    const removeFile = async () => {
      await root.removeEntry(name).catch((error) => console.warn("[parserlib] временный EPUB не удалён", error));
    };
    remove = removeFile;
    if (typeof handle.createWritable !== "function") return;
    const writer = await handle.createWritable();
    let closed = false;
    remove = undefined;
    return {
      writer,
      async finish() {
        await writer.close();
        closed = true;
        const file = await handle.getFile();
        return file.type === EPUB_MIME ? file : file.slice(0, file.size, EPUB_MIME);
      },
      async cleanup() {
        if (!closed) await writer.abort().catch(() => {});
        await removeFile();
      },
    };
  } catch (error) {
    if (!(error instanceof DOMException) ||
        !["NotSupportedError", "NotAllowedError", "SecurityError"].includes(error.name)) {
      throw error;
    }
    console.warn("[parserlib] файловое хранилище недоступно, EPUB собирается в памяти", error);
  } finally {
    await remove?.();
  }
}

export async function generateEpub(zip: JSZip, registerCleanup?: RegisterExportCleanup): Promise<Blob> {
  if (registerCleanup) {
    const output = await openTemporaryEpub();
    if (output) {
      try {
        await writeZip(zip, output.writer);
        const file = await output.finish();
        registerCleanup(output.cleanup);
        return file;
      } catch (error) {
        await output.cleanup();
        throw error;
      }
    }
  }
  return zip.generateAsync({ type: "blob", mimeType: EPUB_MIME });
}
