import type { BookIdentity, DataChunk } from "../core/models";

export interface BookChapter {
  id: number;
  title: string;
  chunks: DataChunk[];
}

export interface Book {
  title: string;
  author?: string;
  coverImage?: { data: Uint8Array; mime: string };
  chapters: BookChapter[];
  identity?: BookIdentity;
}

export interface ExportPageMetrics {
  totalPages: number;
  pagesWithoutCanvas: number;
}

export type RegisterExportCleanup = (cleanup: () => Promise<void>) => void;

export interface ChapterExport {
  addChapter(chapter: BookChapter): Promise<void>;
  finish(coverImage?: Book["coverImage"]): Promise<Blob>;
}

export interface Exporter {
  readonly extension: "fb2" | "epub" | "pdf";
  export(book: Book, reportPages?: (metrics: ExportPageMetrics) => void): Promise<Blob>;
  openChapterExport?(
    book: Pick<Book, "title" | "author" | "identity">,
    registerCleanup: RegisterExportCleanup,
  ): Promise<ChapterExport | undefined>;
  inspectExisting?(file: Blob, title: string, identity?: BookIdentity): Promise<Set<number>>;
  append?(book: Book, file: Blob, registerCleanup?: RegisterExportCleanup): Promise<Blob>;
}
