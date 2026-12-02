import type { TextChunk } from "../core/models";
import { escapeXml } from "./helpers";

export type TextMarkup = "fb2" | "xhtml";

const STYLE_TAGS: Record<TextMarkup, Record<TextChunk["styles"][number], string>> = {
  fb2: { emphasis: "emphasis", strong: "strong" },
  xhtml: { emphasis: "em", strong: "strong" },
};

export function renderTextChunk(chunk: TextChunk, markup: TextMarkup): string {
  let result = escapeXml(chunk.text);
  if (markup === "xhtml") result = result.replace(/\r\n?|\n/g, "<br/>");
  for (const style of [...chunk.styles].reverse()) {
    const tag = STYLE_TAGS[markup][style];
    result = `<${tag}>${result}</${tag}>`;
  }
  return result;
}
