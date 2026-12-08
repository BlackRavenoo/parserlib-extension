import type JSZip from "jszip";
import type { RegisterExportCleanup } from "./types";
import { openTemporaryEpub } from "../lib/epub-temp";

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
