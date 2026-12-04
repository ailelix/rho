import { describe, expect, test } from "bun:test";
import { itemHash, newItems, splitItems } from "../../../src/cron/watch/items.ts";

describe("MCP items", () => {
  test("a JSON array is its elements, stringified", () => {
    expect(splitItems('[{"id":1},"note",3]', "mcp")).toEqual(['{"id":1}', '"note"', "3"]);
  });

  test("an object with exactly one array field uses that field", () => {
    expect(splitItems('{"messages":[{"id":1},{"id":2}],"count":2}', "mcp")).toEqual(['{"id":1}', '{"id":2}']);
  });

  test("an object with two array fields, or no array field, is one opaque item", () => {
    expect(splitItems('{"a":[1],"b":[2]}', "mcp")).toEqual(['{"a":[1],"b":[2]}']);
    expect(splitItems('{"status":"ok"}', "mcp")).toEqual(['{"status":"ok"}']);
  });

  test("nested JSON inside a text block is still split by its outer shape", () => {
    const block = '{"result":[{"payload":"{\\"deep\\":true}"}]}';
    expect(splitItems(block, "mcp")).toEqual(['{"payload":"{\\"deep\\":true}"}']);
  });

  test("non-JSON text is one item, trimmed", () => {
    expect(splitItems("  the mailbox is full  ", "mcp")).toEqual(["the mailbox is full"]);
  });

  test("empty output has no items", () => {
    expect(splitItems("", "mcp")).toEqual([]);
    expect(splitItems("   \n ", "mcp")).toEqual([]);
  });

  test("duplicates within one output collapse, keeping order", () => {
    expect(splitItems('["a","a","b"]', "mcp")).toEqual(['"a"', '"b"']);
  });
});

describe("script items", () => {
  test("each non-empty trimmed line is an item", () => {
    expect(splitItems("  first  \n\n second\r\nthird\n", "script")).toEqual(["first", "second", "third"]);
  });

  test("duplicate lines collapse", () => {
    expect(splitItems("same\nsame\nother", "script")).toEqual(["same", "other"]);
  });

  test("empty output has no items", () => {
    expect(splitItems("\n \n", "script")).toEqual([]);
  });
});

describe("new items", () => {
  test("hashes are stable and unseen items keep gate order, capped", () => {
    expect(itemHash("x")).toBe(itemHash("x"));
    expect(itemHash("x")).not.toBe(itemHash("y"));
    const seen = new Set([itemHash("b")]);
    const got = newItems(["a", "b", "c", "d"], (h) => seen.has(h), 2);
    expect(got.map((x) => x.item)).toEqual(["a", "c"]);
    expect(got.map((x) => x.hash)).toEqual([itemHash("a"), itemHash("c")]);
  });

  test("the same item twice in one batch is offered once", () => {
    expect(newItems(["a", "a", "b"], () => false, 20).map((x) => x.item)).toEqual(["a", "b"]);
  });
});
