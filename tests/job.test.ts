import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { runJob } from "../src/job/run";
import type { JobMetrics, JobView } from "../src/job/run";
import { storeJobPlan } from "../src/lib/job-plan";
import type { JobPlan } from "../src/lib/job-plan";
import { storeAppendFile, takeAppendFile } from "../src/lib/append-file";
import { ext } from "../src/lib/browser";
import { getSource } from "../src/sources/registry";
import { CdnlibsApi } from "../src/sources/cdnlibs";
import { getExporter } from "../src/export/registry";
import type { Book, ExportPageMetrics } from "../src/export/types";
import fb2Exporter from "../src/export/fb2";
import type { ChapterContent, ChapterRef } from "../src/sources/types";
import { mockSession, setGlobal } from "./helpers/extension";

const chapters: ChapterRef[] = [7, 9, 12].map((id) => ({
  id,
  title: `Том 2, Глава ${id}`,
  volume: "2",
  key: `number=${id}&volume=2&branch_id=4`,
  slug: "123--test",
}));

function content(chapter: ChapterRef): ChapterContent {
  return { chunks: [
    { kind: "text", text: chapter.title, styles: ["strong"], startsParagraph: true },
    { kind: "image", data: Uint8Array.of(chapter.id), mime: "image/png" },
  ] };
}

async function setup(t: TestContext, overrides: Partial<JobPlan> = {}) {
  const session = mockSession(t);
  const classes = new Set<string>();
  const metrics: JobMetrics[] = [];
  const view = {
    status: { textContent: "", classList: { add: (name: string) => { classes.add(name); } } },
    title: { textContent: "Загрузка…" },
    progress: { max: 1, value: 0, hidden: true },
    showMetrics: (value: JobMetrics) => { metrics.push(value); },
  } satisfies JobView;
  const plan: JobPlan = {
    sourceKey: "ranobelib",
    token: "test-token",
    format: "epub",
    meta: { id: "123", title: "Книга: главы", author: "Автор" },
    chapters,
    showMetrics: true,
    ...overrides,
  };
  const id = await storeJobPlan(plan);
  const source = await getSource(plan.sourceKey);
  const exporter = await getExporter(plan.format);
  const fetchChapter = t.mock.method(source, "fetchChapter", async (chapter: ChapterRef) => content(chapter));
  const fetchTitle = t.mock.method(source, "fetchTitle");
  const fetchChapters = t.mock.method(source, "fetchChapters");
  const getManga = t.mock.method(CdnlibsApi.prototype, "getManga", async () => ({ id: 123, name: "Книга", rus_name: "Книга" }));
  const blob = new Blob(["готовая книга"], { type: "application/epub+zip" });
  const exportBook = t.mock.method(exporter, "export", async (_book: Book, _reportPages?: (pages: ExportPageMetrics) => void) => blob);
  const download = t.mock.method(ext.downloads, "download", async (_options: chrome.downloads.DownloadOptions) => 42);
  const waitForCompletion = t.mock.method(ext.downloads, "waitForCompletion", async (_id: number) => {});
  const createUrl = t.mock.method(URL, "createObjectURL", (_blob: Blob) => "blob:test-job");
  const revokeUrl = t.mock.method(URL, "revokeObjectURL", (_url: string) => {});
  const fetch = t.mock.fn<typeof globalThis.fetch>(async () => { throw new Error("Неожиданный сетевой запрос."); });
  setGlobal(t, "fetch", fetch);
  t.mock.method(console, "error", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  t.after(() => {
    assert.equal(fetchTitle.mock.callCount(), 0);
    assert.equal(fetchChapters.mock.callCount(), 0);
  });
  return {
    plan, id, view, classes, metrics, session, source, exporter, blob,
    fetchChapter, getManga, exportBook, download, waitForCompletion, createUrl, revokeUrl, fetch, warn,
    run: () => runJob(id, view),
  };
}

async function setupAppend(t: TestContext, existing: number[], overrides: Partial<JobPlan> = {}) {
  const factory = new IDBFactory();
  setGlobal(t, "indexedDB", factory);
  const original = new File(["исходная книга"], "Книга.epub", { type: "application/epub+zip" });
  const appendFileId = await storeAppendFile(original);
  const job = await setup(t, {
    appendFileId,
    meta: { id: "123", title: "Книга: главы", author: "Автор", coverUrl: "https://cover.cdnlibs.org/test.jpg" },
    ...overrides,
  });
  const inspect = t.mock.method(job.exporter, "inspectExisting", async (_file: Blob, _title: string) => new Set(existing));
  const append = t.mock.method(job.exporter, "append", async (_book: Book, _file: Blob) => job.blob);
  return { ...job, original, inspect, append };
}

test("job consumes its plan, preserves selected chapters and saves the exported book", async (t: TestContext): Promise<void> => {
  const job = await setup(t);
  await job.run();

  assert.equal(job.session.stored.size, 0);
  assert.deepEqual(job.fetchChapter.mock.calls.map(({ arguments: args }) => args), chapters.map((chapter) => [chapter, "test-token", undefined]));
  assert.deepEqual(job.exportBook.mock.calls[0]!.arguments[0], {
    title: job.plan.meta.title,
    author: job.plan.meta.author,
    coverImage: undefined,
    chapters: chapters.map((chapter) => ({ id: chapter.id, title: chapter.title, chunks: content(chapter).chunks })),
  });
  assert.equal(job.exportBook.mock.callCount(), 1);
  assert.deepEqual(job.createUrl.mock.calls[0]!.arguments, [job.blob]);
  assert.deepEqual(job.download.mock.calls[0]!.arguments, [{
    url: "blob:test-job", filename: "Книга_ главы.epub", saveAs: false, conflictAction: "uniquify",
  }]);
  assert.deepEqual(job.revokeUrl.mock.calls.map(({ arguments: args }) => args), [["blob:test-job"]]);
  assert.equal(job.view.title.textContent, job.plan.meta.title);
  assert.deepEqual(job.view.progress, { max: 3, value: 3, hidden: false });
  assert.equal(job.view.status.textContent, "Готово, файл сохранён. Вкладку можно закрыть.");
  assert.equal(job.classes.has("error"), false);
  assert.equal(job.fetch.mock.callCount(), 0);
  assert.equal(job.getManga.mock.callCount(), 1);
});

test("job waits for each chapter before fetching the next and exporting", { timeout: 5000 }, async (t: TestContext): Promise<void> => {
  const job = await setup(t, { token: null });
  const entered = Promise.withResolvers<void>();
  const chapterReady = Promise.withResolvers<ChapterContent>();
  job.fetchChapter.mock.mockImplementation(async (chapter) => {
    if (chapter.id === chapters[0]!.id) {
      entered.resolve();
      return chapterReady.promise;
    }
    return content(chapter);
  });
  const pending = job.run();
  await entered.promise;
  assert.equal(job.fetchChapter.mock.callCount(), 1);
  assert.equal(job.exportBook.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
  assert.deepEqual(job.view.progress, { max: 3, value: 0, hidden: false });
  chapterReady.resolve(content(chapters[0]!));
  await pending;
  assert.deepEqual(job.fetchChapter.mock.calls.map(({ arguments: args }) => args[1]), [null, null, null]);
});

test("job reports image bytes and times only the exporter", async (t) => {
  const job = await setup(t, {
    meta: { id: "123", title: "Книга", coverUrl: "https://cover.cdnlibs.org/test.jpg" },
  });
  let now = 0;
  const timeOrigin = 1_800_000_000_000;
  setGlobal(t, "performance", { timeOrigin, now: () => now });
  job.fetchChapter.mock.mockImplementation(async (chapter) => {
    now += 500;
    return content(chapter);
  });
  job.fetch.mock.mockImplementation(async () => {
    now += 200;
    return new Response(Uint8Array.of(11, 22));
  });
  job.exportBook.mock.mockImplementation(async () => {
    now += 80;
    return job.blob;
  });
  job.download.mock.mockImplementation(async () => {
    now += 2_000;
    return 42;
  });

  await job.run();

  assert.deepEqual(job.metrics.map(({ imageBytes }) => imageBytes), [1, 2, 3, 5, 5]);
  assert.deepEqual(job.metrics.at(-1)?.assembly, {
    startedAt: timeOrigin + 1_700,
    finishedAt: timeOrigin + 1_780,
    durationMs: 80,
    outputBytes: job.blob.size,
  });
});

test("job keeps the temporary EPUB until the browser finishes or fails saving", async (t) => {
  for (const downloadFails of [false, true]) {
    await t.test(downloadFails ? "save fails" : "save finishes", async (t) => {
      const job = await setup(t);
      const cleanup = t.mock.fn(async () => {
        assert.equal(job.revokeUrl.mock.callCount(), 1);
      });
      t.mock.method(job.exporter, "openChapterExport", async (_book, registerCleanup) => {
        registerCleanup(cleanup);
        return { addChapter: async () => {}, finish: async () => job.blob };
      });
      job.waitForCompletion.mock.mockImplementation(async () => {
        assert.equal(cleanup.mock.callCount(), 0);
        if (downloadFails) throw new Error("Сохранение прервано.");
      });

      if (downloadFails) await assert.rejects(job.run(), /Сохранение прервано/);
      else await job.run();
      assert.equal(cleanup.mock.callCount(), 1);
      assert.equal(job.metrics.at(-1)?.assembly?.temporaryFile, true);
      assert.equal(job.metrics.at(-1)?.assembly?.streamedChapters, true);
      assert.equal(job.exportBook.mock.callCount(), 0);
    });
  }
});

test("job waits for a chapter to be written before fetching and saves completed chapters after a network error", { timeout: 5000 }, async (t) => {
  const job = await setup(t);
  const started = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const addChapter = t.mock.fn(async (_chapter: Book["chapters"][number]) => {
    started.resolve();
    await written.promise;
  });
  const finish = t.mock.fn(async () => job.blob);
  const cleanup = t.mock.fn(async () => {});
  t.mock.method(job.exporter, "openChapterExport", async (_book, registerCleanup) => {
    registerCleanup(cleanup);
    return { addChapter, finish };
  });
  job.fetchChapter.mock.mockImplementation(async (chapter) => {
    if (chapter.id === 9) throw new Error("Сеть отключена.");
    return content(chapter);
  });

  const pending = job.run();
  await started.promise;
  assert.equal(job.fetchChapter.mock.callCount(), 1);
  assert.equal(finish.mock.callCount(), 0);
  written.resolve();
  await pending;

  assert.deepEqual(job.fetchChapter.mock.calls.map(({ arguments: [chapter] }) => chapter.id), [7, 9]);
  assert.deepEqual(addChapter.mock.calls.map(({ arguments: [chapter] }) => chapter.id), [7]);
  assert.equal(finish.mock.callCount(), 1);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.equal(job.download.mock.callCount(), 1);
  assert.match(job.view.status.textContent, /Файл сохранён с главами 1–1 из 3/);
  assert.equal(job.metrics.at(-1)?.imageBytes, 1);
});

test("job aborts a chapter write failure before fetching more chapters or saving the EPUB", async (t) => {
  const job = await setup(t);
  const finish = t.mock.fn(async () => job.blob);
  const cleanup = t.mock.fn(async () => {});
  t.mock.method(job.exporter, "openChapterExport", async (_book, registerCleanup) => {
    registerCleanup(cleanup);
    return { addChapter: async () => { throw new Error("Ошибка записи."); }, finish };
  });

  await assert.rejects(job.run(), /Ошибка записи/);
  assert.equal(job.fetchChapter.mock.callCount(), 1);
  assert.equal(finish.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
  assert.equal(cleanup.mock.callCount(), 1);
});

test("job downloads without reporting metrics when the plan does not enable them", async (t) => {
  const job = await setup(t, { showMetrics: undefined, format: "pdf" });
  await job.run();
  assert.deepEqual(job.metrics, []);
  assert.equal(job.exportBook.mock.calls[0]?.arguments[1], undefined);
  assert.equal(job.download.mock.callCount(), 1);
});

test("job passes PDF page counts to the view", async (t) => {
  const job = await setup(t, { format: "pdf" });
  const counts = { totalPages: 5, pagesWithoutCanvas: 3 };
  job.exportBook.mock.mockImplementation(async (_book, reportPages) => {
    reportPages?.(counts);
    return job.blob;
  });
  await job.run();
  assert.deepEqual(job.metrics.at(-1)?.assembly?.pageMetrics, counts);
});

test("job saves only completed chapters and stops fetching after a failure", async (t: TestContext): Promise<void> => {
  const job = await setup(t);
  job.fetchChapter.mock.mockImplementation(async (chapter) => {
    if (chapter.id === 9) throw new Error("Нет доступа к главе.");
    return content(chapter);
  });
  await job.run();
  assert.deepEqual(job.fetchChapter.mock.calls.map(({ arguments: args }) => args[0].id), [7, 9]);
  assert.deepEqual(job.exportBook.mock.calls[0]!.arguments[0].chapters.map(({ id }) => id), [7]);
  assert.equal(job.download.mock.callCount(), 1);
  assert.equal(job.revokeUrl.mock.callCount(), 1);
  assert.deepEqual(job.view.progress, { max: 3, value: 1, hidden: false });
  assert.equal(job.classes.has("error"), true);
  assert.match(job.view.status.textContent, /Файл сохранён с главами 1–1 из 3/);
  assert.match(job.view.status.textContent, /На главе 2 загрузка остановилась: Нет доступа к главе\./);
});

test("job does not export or download when the first chapter fails", async (t: TestContext): Promise<void> => {
  const job = await setup(t);
  job.fetchChapter.mock.mockImplementation(async () => { throw "Сеть недоступна."; });
  await assert.rejects(job.run(), /Первая глава не скачалась, сохранять нечего\. Причина: Сеть недоступна\./);
  assert.equal(job.fetchChapter.mock.callCount(), 1);
  assert.equal(job.exportBook.mock.callCount(), 0);
  assert.equal(job.createUrl.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
});

test("job rejects a missing or already consumed plan without fetching chapters", async (t: TestContext): Promise<void> => {
  const job = await setup(t);
  await assert.rejects(runJob("missing", job.view), /Не найдены параметры загрузки/);
  assert.equal(job.fetchChapter.mock.callCount(), 0);
  await job.run();
  await assert.rejects(job.run(), /Не найдены параметры загрузки/);
  assert.equal(job.fetchChapter.mock.callCount(), 3);
  assert.equal(job.download.mock.callCount(), 1);
});

test("job propagates export errors without creating a download URL", async (t: TestContext): Promise<void> => {
  const job = await setup(t);
  const error = new Error("Не удалось собрать EPUB.");
  job.exportBook.mock.mockImplementation(async () => { throw error; });
  await assert.rejects(job.run(), (reason) => reason === error);
  assert.ok(job.metrics.at(-1)?.assembly);
  assert.equal(job.metrics.at(-1)?.assembly?.outputBytes, undefined);
  assert.equal(job.createUrl.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
  assert.equal(job.revokeUrl.mock.callCount(), 0);
  assert.doesNotMatch(job.view.status.textContent, /файл сохранён/i);
});

test("job releases its object URL when the browser rejects the download", async (t: TestContext): Promise<void> => {
  const job = await setup(t);
  const error = new Error("Сохранение запрещено.");
  job.download.mock.mockImplementation(async () => { throw error; });
  await assert.rejects(job.run(), (reason) => reason === error);
  assert.deepEqual(job.revokeUrl.mock.calls.map(({ arguments: args }) => args), [["blob:test-job"]]);
  assert.doesNotMatch(job.view.status.textContent, /файл сохранён/i);
});

test("job keeps the object URL until the browser confirms the file was saved", { timeout: 5000 }, async (t: TestContext): Promise<void> => {
  const job = await setup(t);
  const waitingFor = Promise.withResolvers<number>();
  const completed = Promise.withResolvers<void>();
  job.waitForCompletion.mock.mockImplementation((id) => {
    waitingFor.resolve(id);
    return completed.promise;
  });
  const pending = job.run();
  assert.equal(await waitingFor.promise, 42);
  assert.equal(job.revokeUrl.mock.callCount(), 0);
  assert.equal(job.view.status.textContent, "Сохраняю файл…");
  completed.resolve();
  await pending;
  assert.equal(job.revokeUrl.mock.callCount(), 1);
  assert.match(job.view.status.textContent, /Готово, файл сохранён/);
});

test("job releases the object URL and propagates an interruption after the browser starts saving", async (t: TestContext) => {
  const job = await setup(t);
  const error = new Error("Сохранение файла прервано (CRASH).");
  job.waitForCompletion.mock.mockImplementation(async () => { throw error; });
  await assert.rejects(job.run(), (reason) => reason === error);
  assert.deepEqual(job.revokeUrl.mock.calls.map(({ arguments: args }) => args), [["blob:test-job"]]);
  assert.doesNotMatch(job.view.status.textContent, /файл сохранён/i);
});

test("job appends missing chapters including gaps and passes the original EPUB to the exporter", async (t: TestContext): Promise<void> => {
  const job = await setupAppend(t, [9]);
  await job.run();
  assert.equal(job.metrics.at(-1)?.originalFileBytes, job.original.size);
  assert.equal(job.metrics.at(-1)?.imageBytes, 2);
  assert.equal(job.metrics.at(-1)?.assembly?.outputBytes, job.blob.size);
  assert.deepEqual(job.fetchChapter.mock.calls.map(({ arguments: args }) => args), [chapters[0], chapters[2]].map((chapter) => [chapter, "test-token", undefined]));
  assert.equal(job.inspect.mock.callCount(), 1);
  const [file, title] = job.inspect.mock.calls[0]!.arguments;
  assert.equal(title, job.plan.meta.title);
  assert.equal(await file.text(), await job.original.text());
  assert.equal(job.append.mock.callCount(), 1);
  const [book, appendedFile] = job.append.mock.calls[0]!.arguments;
  assert.equal(appendedFile, file);
  assert.deepEqual(book.chapters.map(({ id }) => id), [7, 12]);
  assert.equal(job.exportBook.mock.callCount(), 0);
  assert.equal(job.fetch.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 1);
  assert.deepEqual(job.view.progress, { max: 2, value: 2, hidden: false });
  await assert.rejects(takeAppendFile(job.plan.appendFileId!), /Выбранный файл не найден/);
});

test("job skips export and download when every selected chapter is already in the EPUB", async (t: TestContext): Promise<void> => {
  const job = await setupAppend(t, [7, 9, 12]);
  await job.run();
  assert.equal(job.fetchChapter.mock.callCount(), 0);
  assert.equal(job.exportBook.mock.callCount(), 0);
  assert.equal(job.append.mock.callCount(), 0);
  assert.equal(job.createUrl.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
  assert.equal(job.fetch.mock.callCount(), 0);
  assert.deepEqual(job.view.progress, { max: 3, value: 3, hidden: false });
  assert.equal(job.view.status.textContent, "Все выбранные главы уже есть в файле. Новый файл не требуется.");
  assert.equal(job.classes.has("error"), false);
});

for (const format of ["fb2", "epub"]) {
  test(`job appends only missing chapters from selected volumes in ${format.toUpperCase()}`, async (t: TestContext): Promise<void> => {
    const selected = [chapters[0]!, { ...chapters[2]!, volume: "10", key: "number=1.5&volume=10&branch_id=4" }];
    const job = await setupAppend(t, [7], { format, chapters: selected });
    await job.run();
    assert.deepEqual(job.fetchChapter.mock.calls.map(({ arguments: [chapter] }) => chapter), [selected[1]]);
    assert.deepEqual(job.append.mock.calls[0]!.arguments[0].chapters.map(({ id }) => id), [12]);
    assert.equal(job.download.mock.callCount(), 1);
  });
}

test("job appends completed new chapters when a later new chapter fails", async (t: TestContext): Promise<void> => {
  const job = await setupAppend(t, [7]);
  job.fetchChapter.mock.mockImplementation(async (chapter) => {
    if (chapter.id === 12) throw new Error("Ошибка иллюстрации.");
    return content(chapter);
  });
  await job.run();
  assert.deepEqual(job.append.mock.calls[0]!.arguments[0].chapters.map(({ id }) => id), [9]);
  assert.equal(job.exportBook.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 1);
  assert.equal(job.revokeUrl.mock.callCount(), 1);
  assert.equal(job.classes.has("error"), true);
  assert.match(job.view.status.textContent, /Файл сохранён с 1 новыми главами из 2/);
  assert.match(job.view.status.textContent, /На главе 2 загрузка остановилась: Ошибка иллюстрации\./);
  assert.deepEqual(job.view.progress, { max: 2, value: 1, hidden: false });
});

test("job does not rewrite the EPUB if the first new chapter fails", async (t: TestContext): Promise<void> => {
  const job = await setupAppend(t, [7]);
  job.fetchChapter.mock.mockImplementation(async () => { throw new Error("Нет доступа."); });
  await assert.rejects(job.run(), /Первая новая глава не скачалась, исходный файл не изменён\. Причина: Нет доступа\./);
  assert.equal(job.fetchChapter.mock.callCount(), 1);
  assert.equal(job.append.mock.callCount(), 0);
  assert.equal(job.exportBook.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
});

test("job rejects append for formats that do not support it before fetching chapters", async (t: TestContext): Promise<void> => {
  const job = await setup(t, { format: "pdf", appendFileId: "existing-file" });
  await assert.rejects(job.run(), /Формат PDF не поддерживает докачку/);
  assert.equal(job.fetchChapter.mock.callCount(), 0);
  assert.equal(job.exportBook.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
});

test("job rejects an unavailable append file before fetching chapters", async (t: TestContext): Promise<void> => {
  const job = await setupAppend(t, []);
  await takeAppendFile(job.plan.appendFileId!);
  await assert.rejects(job.run(), /Выбранный файл не найден/);
  assert.equal(job.inspect.mock.callCount(), 0);
  assert.equal(job.fetchChapter.mock.callCount(), 0);
  assert.equal(job.append.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
});

test("job stops if EPUB inspection fails instead of downloading or replacing its content", async (t: TestContext): Promise<void> => {
  const job = await setupAppend(t, []);
  const error = new Error("Название книги не совпадает.");
  job.inspect.mock.mockImplementation(async () => { throw error; });
  await assert.rejects(job.run(), (reason) => reason === error);
  assert.equal(job.fetchChapter.mock.callCount(), 0);
  assert.equal(job.append.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
});

for (const { sourceKey, coverUrl, mime } of [
  { sourceKey: "hentailib", coverUrl: "https://cover.hentaicdn.org/test.png", mime: "image/png" },
  { sourceKey: "ranobelib", coverUrl: "https://cover.cdnlibs.org/test.jpg", mime: null },
]) {
  test(`${sourceKey} job includes cover bytes with ${mime ?? "default MIME"} in the exported book`, async (t: TestContext): Promise<void> => {
    const job = await setup(t, { sourceKey, meta: { id: "123", title: "Книга", coverUrl } });
    job.fetch.mock.mockImplementation(async () => new Response(Uint8Array.of(1, 2, 3), {
      headers: mime ? { "content-type": mime } : {},
    }));
    await job.run();
    assert.deepEqual(job.fetch.mock.calls[0]!.arguments, [job.plan.meta.coverUrl]);
    assert.equal(job.getManga.mock.callCount(), 0);
    assert.deepEqual(job.exportBook.mock.calls[0]!.arguments[0].coverImage, {
      data: Uint8Array.of(1, 2, 3), mime: mime ?? "image/jpeg",
    });
    assert.equal(job.warn.mock.callCount(), 0);
  });
}

for (const { sourceKey, siteId, knownCover } of [
  { sourceKey: "mangalib", siteId: "1", knownCover: false },
  { sourceKey: "ranobelib", siteId: "3", knownCover: false },
  { sourceKey: "ranobelib", siteId: "3", knownCover: true },
]) {
  test(`${sourceKey} job downloads its cover from CDNLibs ${knownCover ? "using the plan URL" : "using title metadata"}`, async (t) => {
    const coverPath = "/uploads/cover/test/cover/test.jpg?size=large";
    const coverUrl = `https://cover.mangalib.me${coverPath}`;
    const downloadUrl = `https://cover.cdnlibs.org${coverPath}`;
    const metadataUrl = `https://api.cdnlibs.org/api/manga/${chapters[0]!.slug}?fields[]=teams&fields[]=authors`;
    const job = await setup(t, {
      sourceKey, meta: { id: "123", title: "Книга", ...(knownCover && { coverUrl }) },
    });
    job.getManga.mock.restore();
    job.fetch.mock.mockImplementation(async (input, init) => {
      if (input === metadataUrl) {
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("Site-Id"), siteId);
        assert.equal(headers.get("Authorization"), "Bearer test-token");
        return Response.json({ data: { cover: { filename: "test.jpg", md: coverUrl } } });
      }
      assert.equal(input, downloadUrl);
      assert.equal(init, undefined);
      return new Response(Uint8Array.of(255, 216, 255), { headers: { "content-type": "image/jpeg" } });
    });

    await job.run();

    assert.deepEqual(job.fetch.mock.calls.map(({ arguments: args }) => args[0]),
      knownCover ? [downloadUrl] : [metadataUrl, downloadUrl]);
    assert.deepEqual(job.exportBook.mock.calls[0]!.arguments[0].coverImage, {
      data: Uint8Array.of(255, 216, 255), mime: "image/jpeg",
    });
    assert.equal(job.warn.mock.callCount(), 0);
  });
}

test("RanobeLib job omits chapter illustrations and still exports the cover", async (t) => {
  const coverUrl = "https://cover.cdnlibs.org/test.jpg";
  const selected = chapters[0]!;
  const chapterUrl = `https://api.cdnlibs.org/api/manga/${selected.slug}/chapter?${selected.key}`;
  const job = await setup(t, {
    chapters: [selected],
    skipIllustrations: true,
    meta: { id: "123", title: "Книга", coverUrl },
  });
  job.fetchChapter.mock.restore();
  job.fetch.mock.mockImplementation(async (input) => {
    if (input === coverUrl) return new Response(Uint8Array.of(255, 216, 255));
    assert.equal(input, chapterUrl);
    return Response.json({ data: {
      branch_id: 4,
      attachments: [{ name: "picture", url: "/picture.jpg" }],
      content: { type: "doc", content: [
        { type: "paragraph", content: [{ type: "text", text: "Текст главы" }] },
        { type: "image", attrs: { images: [{ image: "picture" }] } },
      ] },
    } });
  });

  await job.run();

  assert.deepEqual(job.fetch.mock.calls.map(({ arguments: [url] }) => url), [chapterUrl, coverUrl]);
  const book = job.exportBook.mock.calls[0]!.arguments[0];
  assert.deepEqual(book.coverImage, { data: Uint8Array.of(255, 216, 255), mime: "image/jpeg" });
  assert.deepEqual(book.chapters, [{
    id: selected.id,
    title: selected.title,
    chunks: [{ kind: "text", text: "Текст главы", styles: [], startsParagraph: true }],
  }]);
  assert.equal(job.download.mock.callCount(), 1);
});

test("job saves chapters when optional cover metadata is unavailable", async (t) => {
  const job = await setup(t);
  job.getManga.mock.mockImplementation(async () => { throw new Error("Метаданные недоступны."); });

  await job.run();

  assert.equal(job.fetch.mock.callCount(), 0);
  assert.equal(job.exportBook.mock.calls[0]!.arguments[0].coverImage, undefined);
  assert.equal(job.download.mock.callCount(), 1);
  assert.equal(job.warn.mock.callCount(), 1);
});

for (const failure of ["http", "network", "body"] as const) {
  test(`job still saves chapters after a cover ${failure} failure`, async (t: TestContext): Promise<void> => {
    const job = await setup(t, { meta: { id: "123", title: "Книга", coverUrl: "https://cover.cdnlibs.org/test.jpg" } });
    job.fetch.mock.mockImplementation(async () => {
      if (failure === "network") throw new Error("Обложка недоступна.");
      if (failure === "http") return new Response(null, { status: 404 });
      const response = new Response(Uint8Array.of(1));
      t.mock.method(response, "arrayBuffer", async () => { throw new Error("Обрыв ответа обложки."); });
      return response;
    });
    await job.run();
    assert.equal(job.exportBook.mock.calls[0]!.arguments[0].coverImage, undefined);
    assert.equal(job.download.mock.callCount(), 1);
    assert.equal(job.warn.mock.callCount(), 1);
    assert.equal(job.classes.has("error"), false);
    assert.match(job.view.status.textContent, /Готово, файл сохранён/);
  });
}

test("job page reads the plan ID from its URL and displays startup failures in the DOM", async (t: TestContext): Promise<void> => {
  const job = await setup(t);
  const elements = {
    status: job.view.status,
    title: job.view.title,
    bar: job.view.progress,
    metrics: { hidden: true, textContent: "" },
  };
  setGlobal(t, "document", { getElementById: (id: keyof typeof elements) => elements[id] });
  setGlobal(t, "location", { search: `?plan=${encodeURIComponent(job.id)}` });
  job.fetchChapter.mock.mockImplementation(async () => { throw new Error("Нет доступа."); });
  await import("../src/job/job");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(job.session.stored.size, 0);
  assert.equal(job.view.title.textContent, job.plan.meta.title);
  assert.equal(job.classes.has("error"), true);
  assert.equal(job.view.status.textContent, "Ошибка: Первая глава не скачалась, сохранять нечего. Причина: Нет доступа.");
  assert.equal(job.download.mock.callCount(), 0);
});

test("job sends the selected translation identity to EPUB inspection and export", async (t: TestContext): Promise<void> => {
  const selected = chapters.map((chapter) => ({ ...chapter, branchId: 4 }));
  const job = await setupAppend(t, [7], { branchId: 4, chapters: selected });
  await job.run();
  const identity = { sourceKey: "ranobelib", titleId: "123", branchId: 4 };
  assert.deepEqual(job.inspect.mock.calls[0]!.arguments[2], identity);
  assert.deepEqual(job.append.mock.calls[0]!.arguments[0].identity, identity);
  assert.deepEqual(job.fetchChapter.mock.calls.map(({ arguments: args }) => args[0].branchId), [4, 4]);
});

test("job records source identity for the main translation too", async (t: TestContext): Promise<void> => {
  const selected = chapters.map((chapter) => ({ ...chapter, branchId: null, key: chapter.key.replace("&branch_id=4", "") }));
  const job = await setup(t, { branchId: null, chapters: selected });
  await job.run();
  assert.deepEqual(job.exportBook.mock.calls[0]!.arguments[0].identity, { sourceKey: "ranobelib", titleId: "123", branchId: null });
});

test("job refuses mixed branches or a mismatched request key before downloading", async (t: TestContext): Promise<void> => {
  const job = await setup(t, { branchId: 4 });
  await assert.rejects(job.run(), /другой ветки/);
  assert.equal(job.fetchChapter.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
  const id = await storeJobPlan({ ...job.plan, chapters: chapters.map((chapter) => ({ ...chapter, branchId: 4, key: "number=1&volume=2&branch_id=5" })) });
  await assert.rejects(runJob(id, job.view), /другой ветки/);
  assert.equal(job.fetchChapter.mock.callCount(), 0);
});

async function setupFb2(t: TestContext, selectedIdentity = { sourceKey: "ranobelib", titleId: "123", branchId: 4 }) {
  setGlobal(t, "indexedDB", new IDBFactory());
  const original = await fb2Exporter.export({
    title: "Книга: главы", identity: selectedIdentity,
    chapters: [chapters[0]!, chapters[2]!].map((chapter) => ({ id: chapter.id, title: chapter.title, chunks: content(chapter).chunks })),
  });
  const appendFileId = await storeAppendFile(new File([original], "Книга.fb2", { type: original.type }));
  const selected = chapters.map((chapter) => ({ ...chapter, branchId: 4 }));
  return { original, ...await setup(t, { format: "fb2", branchId: 4, chapters: selected, appendFileId }) };
}

test("FB2 job uses the real exporter to skip old chapters, fill a gap and retain old content", async (t: TestContext): Promise<void> => {
  const job = await setupFb2(t);
  await job.run();
  assert.deepEqual(job.fetchChapter.mock.calls.map(({ arguments: args }) => args[0].id), [9]);
  assert.equal(job.exportBook.mock.callCount(), 0);
  const completed = job.createUrl.mock.calls[0]!.arguments[0];
  const xml = await completed.text();
  assert.deepEqual([...xml.matchAll(/<section id="chapter_(\d+)"/g)].map((match) => Number(match[1])), [7, 9, 12]);
  assert.equal(completed.type, "application/x-fictionbook+xml");
  assert.match(job.download.mock.calls[0]!.arguments[0].filename!, /\.fb2$/);
  assert.match(job.view.status.textContent, /Готово, файл сохранён/);
});

test("FB2 job stops before fetching when the file belongs to another branch", async (t: TestContext): Promise<void> => {
  const job = await setupFb2(t, { sourceKey: "ranobelib", titleId: "123", branchId: 5 });
  await assert.rejects(job.run(), /ветка перевода в FB2 не совпадают/);
  assert.equal(job.fetchChapter.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
});

test("FB2 job skips saving when all selected chapters are present", async (t: TestContext): Promise<void> => {
  const job = await setupFb2(t);
  const id = await storeJobPlan({ ...job.plan, chapters: [job.plan.chapters[0]!, job.plan.chapters[2]!] });
  await runJob(id, job.view);
  assert.equal(job.fetchChapter.mock.callCount(), 0);
  assert.equal(job.download.mock.callCount(), 0);
  assert.match(job.view.status.textContent, /Все выбранные главы уже есть/);
});
