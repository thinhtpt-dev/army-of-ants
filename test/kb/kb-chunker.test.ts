import { describe, expect, it } from "vitest";
import { chunkText } from "../../src/kb/kb-chunker.js";
import { numberedLines } from "./kb-test-helpers.js";

describe("chunkText", () => {
  it("returns no chunks for empty or blank text", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("\n  \n\n")).toEqual([]);
  });

  it("keeps a short file as one chunk with 1-based inclusive lines", () => {
    const chunks = chunkText("a\nb\nc\n");
    expect(chunks).toEqual([{ startLine: 1, endLine: 3, text: "a\nb\nc" }]);
  });

  it("uses 60-line windows with 10-line overlap", () => {
    const chunks = chunkText(numberedLines(130));
    expect(chunks.map((c) => [c.startLine, c.endLine])).toEqual([[1, 60], [51, 110], [101, 130]]);
    const second = chunks[1]!.text.split("\n");
    expect(second[0]).toBe("line 51");
    expect(second.at(-1)).toBe("line 110");
  });

  it("does not emit a redundant tail chunk when the window ends exactly at EOF", () => {
    expect(chunkText(numberedLines(60)).map((c) => [c.startLine, c.endLine])).toEqual([[1, 60]]);
    expect(chunkText(numberedLines(110)).map((c) => [c.startLine, c.endLine])).toEqual([[1, 60], [51, 110]]);
  });

  it("handles CRLF and rejects invalid windows", () => {
    expect(chunkText("x\r\ny")[0]).toMatchObject({ startLine: 1, endLine: 2, text: "x\ny" });
    expect(() => chunkText("x", 10, 10)).toThrow();
  });
});
