import assert from "node:assert/strict";
import test from "node:test";
import { ext } from "../src/lib/browser";
import { tokenFingerprint } from "../src/lib/popup-cache";
import mangalib from "../src/sources/mangalib";
import { mockSession, setGlobal } from "./helpers/extension";
import { Element, popupElements } from "./helpers/popup";

test("MangaLib popup reads the DOM heading even when Open Graph contains the site title", { timeout: 5000 }, async (t) => {
  const slug = "89959--yeokdagp-yeongji-sulgyesa";
  const url = `https://mangalib.org/ru/manga/${slug}`;
  const siteTitle = "Читать мангу онлайн на русском. Манга онлайн. Манхва онлайн. Маньхуа онлайн – MangaLIB";
  const title = "Система всемогущего дизайнера";
  const elements = popupElements();
  const session = mockSession(t);
  session.stored.set("popup-data:5", {
    identity: JSON.stringify(["volumes-v1", "mangalib", slug, "123456", await tokenFingerprint(null)]),
    meta: { id: "89959", title: siteTitle },
    chapters: [{ id: 1, slug, volume: "1", title: "Глава 1", key: "number=1&volume=1" }],
  });

  setGlobal(t, "document", {
    getElementById: (id: string) => elements[id],
    createElement: () => new Element(),
    querySelector: (selector: string) => {
      if (selector === "div > h1 > span") return { textContent: title };
      return selector === 'meta[property="og:title"]' ? { getAttribute: () => siteTitle } : null;
    },
  });
  setGlobal(t, "chrome", {
    runtime: { getURL: (path: string) => `chrome-extension://test/${path}` },
    declarativeNetRequest: { updateDynamicRules: async () => {}, updateSessionRules: async () => {} },
  });
  t.mock.method(console, "info", () => {});
  t.mock.method(ext.storage.local, "get", async () => ({}));
  t.mock.method(ext.tabs, "queryActive", async () => ({ id: 5, url }) as chrome.tabs.Tab);
  t.mock.method(ext.scripting, "executeScript", async ({ func }) => [{
    frameId: 0,
    result: func === mangalib.titleInPage ? func() : func === mangalib.tokenInPage ? null : "123456",
  }]);

  const ready = Promise.withResolvers<void>();
  const cacheWrite = ext.storage.session.set;
  t.mock.method(ext.storage.session, "set", async (items) => {
    await cacheWrite(items);
    ready.resolve();
  });
  const requests = t.mock.fn<typeof fetch>(async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === `/api/manga/${slug}/chapters`) {
      return Response.json({ data: [{ index: 25, volume: "1", number: "25", branch_id: null }] });
    }
    throw new Error(`Неожиданный запрос: ${input}`);
  });
  setGlobal(t, "fetch", requests);

  await import("../src/popup/popup");
  await ready.promise;

  assert.equal(elements.source!.textContent, `MangaLib: ${title}`);
  assert.equal(elements["chapter-count"]!.textContent, "Найдено глав: 1");
  assert.equal(requests.mock.callCount(), 1);
  assert.equal((session.stored.get("popup-data:5") as { meta: { title: string } }).meta.title, title);
});
