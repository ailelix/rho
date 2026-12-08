import { describe, expect, test } from "bun:test";
import { knownPlaces } from "../../src/app/places.ts";

describe("knownPlaces", () => {
  test("home channels first, then session places newest first, once each, without peer places", () => {
    const out = knownPlaces({
      homes: [{ id: "discord:dm-1", platform: "Discord" }],
      sessions: [
        { id: "a2a:ctx-1", title: "A2A ctx-1" },
        { id: "telegram:dm-9", title: "Telegram DM" },
        { id: "discord:dm-1", title: "DM" },
      ],
      peerPlatforms: new Set(["a2a"]),
      web: true,
    });
    expect(out).toEqual([
      { id: "discord:dm-1", title: "DM", home: true },
      { id: "telegram:dm-9", title: "Telegram DM", home: false },
      { id: "web:web", title: "WebUI", home: false },
    ]);
  });

  test("a home channel with no session yet is titled by its platform", () => {
    expect(knownPlaces({ homes: [{ id: "telegram:dm-2", platform: "Telegram" }], sessions: [], peerPlatforms: new Set(), web: false }))
      .toEqual([{ id: "telegram:dm-2", title: "Telegram", home: true }]);
  });
});
