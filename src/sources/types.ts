import type { DataChunk } from "../core/models";
import type { RequestPatch } from "../lib/headers";

export interface ChapterRef {
  id: number;
  title: string;
  volume: string;
  key: string;
  slug: string;
  branchId?: number | null;
  branchName?: string;
}

export interface TitleMeta {
  id: string;
  title: string;
  author?: string;
  coverUrl?: string;
}

export interface ChapterContent {
  chunks: DataChunk[];
}

export interface ChapterFetchOptions {
  skipIllustrations?: boolean;
}

export interface Source {
  readonly key: string;
  readonly kind: "manga" | "novel";
  readonly requiresAuth?: boolean;

  titleSlug(url: string): string | null;

  readonly titleInPage?: () => string | null;

  readonly tokenInPage?: () => string | null;

  readonly requestPatch?: (pageUrl: string) => RequestPatch;

  resolveCoverUrl?(slug: string | undefined, token: string | null, coverUrl?: string): Promise<string | undefined>;
  fetchTitle(url: string, token: string | null): Promise<{ meta: TitleMeta; chapters: ChapterRef[] }>;

  fetchChapters(url: string, token: string | null): Promise<ChapterRef[]>;

  fetchChapter(chapter: ChapterRef, token: string | null, options?: ChapterFetchOptions): Promise<ChapterContent>;
}
