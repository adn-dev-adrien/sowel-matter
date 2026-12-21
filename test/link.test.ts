import mqtt from "mqtt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Link } from "../src/link.js";
import { createLogger } from "../src/log.js";
import { FakeRecipe, LIGHT, TestBroker, until } from "./helpers.js";

let broker: TestBroker;
let recipe: FakeRecipe;
let link: Link;
let logs: string[];

beforeEach(async () => {
  broker = await new TestBroker().start();
  recipe = await FakeRecipe.connect(broker.url);
  logs = [];
  link = new Link({ url: broker.url, log: createLogger((l) => logs.push(l)) });
  await until(() => link.brokerUp);
});
afterEach(async () => {
  await link.close().catch(() => {});
  await recipe.close();
  await broker.stop();
});

describe("what the recipe publishes", () => {
  it("is read, validated and bounded", async () => {
    await recipe.online();
    await recipe.equipments([
      LIGHT,
      { ...LIGHT, id: "bad id with spaces" },
      { ...LIGHT, id: "equipments" },
      { ...LIGHT, id: "11111111-aaaa-bbbb-cccc-000000000009", kind: "lamp" },
      { ...LIGHT, id: "11111111-aaaa-bbbb-cccc-00000000000a", name: "" },
      LIGHT, // duplicate
      "junk",
    ]);
    await until(() => link.equipments !== null);
    expect([...link.equipments!.keys()]).toEqual([LIGHT.id]);
    expect(link.sowelOnline).toBe(true);
  });

  it("ignores malformed messages and keeps what it had", async () => {
    await recipe.equipments([LIGHT]);
    await until(() => link.equipments?.size === 1);
    await recipe.raw("sowel-matter/equipments", "{not json");
    await recipe.raw("sowel-matter/equipments", '{"a":1}');
    await recipe.raw(`sowel-matter/${LIGHT.id}`, "{not json");
    await recipe.raw(`sowel-matter/${LIGHT.id}`, '{"on":true}'); // no reachable flag
    await recipe.state(LIGHT.id, { reachable: true, position: 180, on: "yes", gate: "ajar" });
    await until(() => link.states.has(LIGHT.id));
    expect(link.equipments!.size).toBe(1);
    expect(link.states.get(LIGHT.id)).toEqual({ reachable: true, on: null, position: null, gate: null });
  });

  it("an empty retained message forgets a state", async () => {
    await recipe.state(LIGHT.id, { reachable: true });
    await until(() => link.states.has(LIGHT.id));
    await recipe.raw(`sowel-matter/${LIGHT.id}`, "");
    await until(() => !link.states.has(LIGHT.id));
  });
});

describe("service state and warnings", () => {
  it("announces itself online (retained) and offline on a clean stop", async () => {
    const seen: string[] = [];
    const spy = mqtt.connect(broker.url);
    spy.on("message", (_t, p) => seen.push(p.toString()));
    await spy.subscribeAsync("sowel-matter/service/state");
    await until(() => seen.includes("online"));
    await link.close();
    await until(() => seen.includes("offline"));
    await spy.endAsync(true);
  });

  it("warns about a lost broker once a minute at most", async () => {
    await broker.cut();
    await until(() => logs.some((l) => l.includes("Broker")), 8000, "first warning");
    await new Promise((r) => setTimeout(r, 3500)); // several reconnection attempts
    expect(logs.filter((l) => l.includes('"level":"warn"') && l.includes("Broker")).length).toBe(1);
    expect(logs.join("")).not.toMatch(/password|secret/i);
  }, 20000);
});
