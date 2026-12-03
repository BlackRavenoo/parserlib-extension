import type { ChapterContent, ChapterFetchOptions, ChapterRef, Source, TitleMeta } from "./types";
import type { DataChunk, TextStyle } from "../core/models";
import { CdnlibsApi, chapterRefs } from "./cdnlibs";
import type { SiteHeaders } from "./cdnlibs";
import { libSocialTitle, libSocialToken, libSocialRequestPatch } from "./libsocial";

const SLUG_RE = /ranobelib\.me\/\w+\/(?:(?:book|manga)\/)?(\d+--[a-z0-9_-]+)(?=[/?#]|$)/;
const SITE_ORIGIN = "https://ranobelib.me";
const HTML_BLOCK_CONTAINERS = new Set(["article", "body", "div", "main", "section"]);
const HTML_INLINE_TAGS = new Set(["b", "em", "i", "span", "strong"]);
const LEADING_INLINE_WHITESPACE = /^[^\S\r\n]+/;
const TRAILING_INLINE_WHITESPACE = /[^\S\r\n]+$/;

const SITE: SiteHeaders = { siteId: "3", service: "ranobelib" };
const api = new CdnlibsApi();

function extractSlug(url: string): string {
  const match = SLUG_RE.exec(url);
  if (!match) {
    throw new Error(
      `Не удалось вытащить slug тайтла из ссылки RanobeLib: ${url}. ` +
        `Ожидается что-то вроде https://ranobelib.me/ru/book/12345--title`
    );
  }
  return match[1]!;
}

function absolute(src: string): string {
  try {
    return new URL(src, SITE_ORIGIN).href;
  } catch {
    return src;
  }
}

interface TextRun {
  text: string;
  styles: TextStyle[];
}

type ReportUnsupportedNode = (name: string) => void;
type AddIllustration = (src: string, chunks: DataChunk[]) => Promise<void>;

async function downloadIllustration(src: string, chunks: DataChunk[]): Promise<void> {
  const { data, mime } = await api.getImageByUrl(absolute(src));
  chunks.push({ kind: "image", data, mime });
}

function addTextRun(runs: TextRun[], text: string, styles: TextStyle[]): void {
  if (!text) return;
  const previous = runs[runs.length - 1];
  if (previous && previous.styles.join("|") === styles.join("|")) {
    previous.text += text;
  } else {
    runs.push({ text, styles });
  }
}

function trimTextRuns(runs: TextRun[]): TextRun[] {
  const result = runs.filter((run) => run.text.length > 0).map((run) => ({ ...run }));
  const first = result[0];
  const last = result[result.length - 1];
  if (first) first.text = first.text.replace(LEADING_INLINE_WHITESPACE, "");
  if (last) last.text = last.text.replace(TRAILING_INLINE_WHITESPACE, "");
  return result.filter((run) => run.text.length > 0);
}

function htmlStyles(tag: string, inherited: TextStyle[]): TextStyle[] {
  const styles = new Set(inherited);
  if (tag === "em" || tag === "i") styles.add("emphasis");
  if (tag === "strong" || tag === "b") styles.add("strong");
  return [...styles];
}

function textChunksFromRuns(runs: TextRun[], headingLevel?: number): DataChunk[] {
  return trimTextRuns(runs).map((run, index) => ({
    kind: "text",
    text: run.text,
    styles: run.styles,
    startsParagraph: index === 0,
    ...(headingLevel !== undefined && { headingLevel }),
  }));
}

function validHeadingLevel(level: unknown): number | undefined {
  return typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6
    ? level
    : undefined;
}

function parseProseMirrorStyles(marks: any, inherited: TextStyle[]): TextStyle[] {
  const styles = new Set(inherited);
  if (!Array.isArray(marks)) return [...styles];
  for (const mark of marks) {
    const type = mark?.type;
    if (type === "em" || type === "italic") styles.add("emphasis");
    if (type === "strong" || type === "bold") styles.add("strong");
  }
  return [...styles];
}

function nodeTypeName(type: unknown): string {
  return typeof type === "string" && type.length > 0 ? type : "узел без type";
}

function collectProseMirrorText(
  node: any,
  runs: TextRun[],
  reportUnsupported: ReportUnsupportedNode | undefined,
  inherited: TextStyle[] = []
): void {
  const styles = parseProseMirrorStyles(node?.marks, inherited);
  if (node?.type === "text") {
    addTextRun(runs, typeof node.text === "string" ? node.text : "", styles);
    return;
  }
  if (node?.type === "hardBreak") {
    addTextRun(runs, "\n", styles);
    return;
  }

  if (node?.type !== "paragraph" && node?.type !== "heading") reportUnsupported?.(nodeTypeName(node?.type));
  const content = Array.isArray(node?.content) ? node.content : [];
  for (const child of content) collectProseMirrorText(child, runs, reportUnsupported, styles);
}

async function parseHtmlToChunks(
  html: string,
  reportUnsupported: ReportUnsupportedNode,
  addIllustration: AddIllustration,
  skipIllustrations: boolean
): Promise<DataChunk[]> {
  let root: Node;
  if (skipIllustrations) {
    const template = document.createElement("template");
    template.innerHTML = html;
    root = template.content;
  } else {
    root = new DOMParser().parseFromString(html, "text/html").body;
  }
  const chunks: DataChunk[] = [];

  const addImage = async (node: HTMLImageElement, target: DataChunk[]): Promise<void> => {
    const src = node.getAttribute("src");
    if (src) await addIllustration(src, target);
  };

  const parseBlock = async (block: Element, headingLevel?: number): Promise<void> => {
    const blockChunks: DataChunk[] = [];
    let runs: TextRun[] = [];
    const flushText = () => {
      runs.forEach((run) => blockChunks.push({
        kind: "text",
        text: run.text,
        styles: run.styles,
        startsParagraph: false,
        ...(headingLevel !== undefined && { headingLevel }),
      }));
      runs = [];
    };
    const visit = async (node: Node, inherited: TextStyle[]): Promise<void> => {
      if (node.nodeType === Node.TEXT_NODE) {
        addTextRun(runs, (node.nodeValue ?? "").replace(/\r\n?|\n/g, " "), inherited);
      } else if (node instanceof HTMLBRElement) {
        addTextRun(runs, "\n", inherited);
      } else if (node instanceof HTMLImageElement) {
        if (!skipIllustrations) flushText();
        await addImage(node, blockChunks);
      } else {
        let styles = inherited;
        if (node instanceof Element) {
          const tag = node.tagName.toLowerCase();
          if (!HTML_INLINE_TAGS.has(tag)) reportUnsupported(`<${tag}>`);
          styles = htmlStyles(tag, inherited);
        }
        for (const child of node.childNodes) await visit(child, styles);
      }
    };
    for (const child of block.childNodes) await visit(child, []);
    flushText();

    const first = blockChunks[0];
    const last = blockChunks[blockChunks.length - 1];
    if (first?.kind === "text") first.text = first.text.replace(LEADING_INLINE_WHITESPACE, "");
    if (last?.kind === "text") last.text = last.text.replace(TRAILING_INLINE_WHITESPACE, "");
    let startsParagraph = true;
    for (const chunk of blockChunks) {
      if (chunk.kind === "text") {
        if (!chunk.text) continue;
        chunk.startsParagraph = startsParagraph;
        startsParagraph = false;
      } else {
        startsParagraph = true;
      }
      chunks.push(chunk);
    }
  };

  const visitBlocks = async (node: Node): Promise<void> => {
    if (node instanceof HTMLParagraphElement) {
      await parseBlock(node);
    } else if (node instanceof HTMLHeadingElement) {
      await parseBlock(node, Number(node.tagName.slice(1)));
    } else if (node instanceof HTMLImageElement) {
      await addImage(node, chunks);
    } else {
      if (node instanceof Element) {
        const tag = node.tagName.toLowerCase();
        if (!HTML_BLOCK_CONTAINERS.has(tag)) reportUnsupported(`<${tag}>`);
      } else if (node.nodeType === Node.TEXT_NODE && node.nodeValue?.trim()) {
        reportUnsupported("текст вне абзаца");
      }
      for (const child of node.childNodes) await visitBlocks(child);
    }
  };
  for (const child of root.childNodes) await visitBlocks(child);

  return chunks;
}

export async function parseProseMirrorToChunks(
  doc: any,
  attachments: Map<string, string>,
  reportUnsupported?: ReportUnsupportedNode,
  addIllustration: AddIllustration = downloadIllustration
): Promise<DataChunk[]> {
  const chunks: DataChunk[] = [];
  if (doc?.type !== "doc") reportUnsupported?.(nodeTypeName(doc?.type));
  const content = Array.isArray(doc?.content) ? doc.content : [];

  for (const node of content) {
    if (node?.type === "paragraph") {
      const runs: TextRun[] = [];
      collectProseMirrorText(node, runs, reportUnsupported);
      chunks.push(...textChunksFromRuns(runs));
    } else if (node?.type === "heading") {
      const runs: TextRun[] = [];
      collectProseMirrorText(node, runs, reportUnsupported);
      chunks.push(...textChunksFromRuns(runs, validHeadingLevel(node?.attrs?.level)));
    } else if (node?.type === "image") {
      const images = Array.isArray(node?.attrs?.images) ? node.attrs.images : [];
      for (const item of images) {
        const url = attachments.get(item?.image);
        if (url) await addIllustration(url, chunks);
      }
    } else {
      reportUnsupported?.(nodeTypeName(node?.type));
    }
  }

  return chunks;
}

async function fetchMeta(slug: string, token: string | null): Promise<TitleMeta> {
  api.setAuth(token);
  const manga = await api.getManga(SITE, slug);
  return {
    id: String(manga.id),
    title: manga.rus_name || manga.name,
    author: manga.authors?.[0]?.rus_name || manga.authors?.[0]?.name,
    coverUrl: manga.cover?.default ?? manga.cover?.md,
  };
}

async function fetchChapters(slug: string, token: string | null): Promise<ChapterRef[]> {
  api.setAuth(token);
  const rows = await api.getChapters(SITE, slug);
  return chapterRefs(rows, slug);
}

const source: Source = {
  key: "ranobelib",
  kind: "novel",

  titleSlug(url: string): string | null {
    return SLUG_RE.exec(url)?.[1] ?? null;
  },

  titleInPage: libSocialTitle,

  tokenInPage: libSocialToken,

  requestPatch: libSocialRequestPatch,

  resolveCoverUrl: (slug, token, coverUrl) => api.resolveCoverUrl(SITE, slug, token, coverUrl),

  async fetchTitle(url: string, token: string | null): Promise<{ meta: TitleMeta; chapters: ChapterRef[] }> {
    const slug = extractSlug(url);

    const [meta, chapters] = await Promise.all([
      fetchMeta(slug, token),
      fetchChapters(slug, token),
    ]);

    return { meta, chapters };
  },

  async fetchChapters(url: string, token: string | null): Promise<ChapterRef[]> {
    return fetchChapters(extractSlug(url), token);
  },

  async fetchChapter(chapter: ChapterRef, token: string | null, options?: ChapterFetchOptions): Promise<ChapterContent> {
    api.setAuth(token);
    const data = await api.getChapterData(SITE, chapter.slug, chapter.key);
    const content = data.content;

    const isHtml = typeof content === "string";
    if (!isHtml && (!content || typeof content !== "object")) {
      throw new Error(
        `Глава «${chapter.title}»: не удалось распознать формат содержимого (${typeof content}).`
      );
    }

    const unsupported = new Map<string, number>();
    const reportUnsupported = (name: string) => {
      unsupported.set(name, (unsupported.get(name) ?? 0) + 1);
    };
    const skipIllustrations = options?.skipIllustrations === true;
    let skippedIllustration = false;
    const addIllustration: AddIllustration = skipIllustrations
      ? async () => { skippedIllustration = true; }
      : downloadIllustration;
    try {
      const chunks = isHtml
        ? await parseHtmlToChunks(content, reportUnsupported, addIllustration, skipIllustrations)
        : await parseProseMirrorToChunks(
          content,
          new Map((data.attachments ?? []).map((a) => [a.name, a.url])),
          reportUnsupported,
          addIllustration
        );
      if (chunks.length === 0 && !skippedIllustration) {
        throw new Error(`Глава «${chapter.title}» не содержит ни текста, ни иллюстраций.`);
      }
      return { chunks };
    } finally {
      if (unsupported.size > 0) {
        console.log(
          `[parserlib] RanobeLib, глава «${chapter.title}» (${chapter.slug}, ${chapter.key}): неподдерживаемые узлы ${isHtml ? "HTML" : "ProseMirror"}`,
          Object.fromEntries(unsupported)
        );
      }
    }
  },
};

export default source;
