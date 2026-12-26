import { describe, expect, test } from "bun:test";
import { liveStatus } from "../../web/src/lib/live-status.ts";

describe("liveStatus", () => {
  test("with tool lines the first line stays an ellipsis and the progress line comes last, below them", () => {
    expect(liveStatus("2/50: 📖 read b", ["📖 read: a", "📖 read: b"], 8)).toEqual({
      head: "…", hidden: 0, lines: ["📖 read: a", "📖 read: b", "2/50: 📖 read b"],
    });
  });

  test("tool lines without a progress line yet", () => {
    expect(liveStatus(undefined, ["a"], 8)).toEqual({ head: "…", hidden: 0, lines: ["a"] });
  });

  test("only the last tool lines show, the older ones are counted", () => {
    expect(liveStatus("p", ["a", "b", "c"], 2)).toEqual({ head: "…", hidden: 1, lines: ["b", "c", "p"] });
  });

  test("without tool lines (default progress) the single progress line is the first line", () => {
    expect(liveStatus("p", [], 8)).toEqual({ head: "p", hidden: 0, lines: [] });
    expect(liveStatus(undefined, [], 8)).toEqual({ head: "…", hidden: 0, lines: [] });
  });
});
