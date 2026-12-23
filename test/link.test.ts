import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Link } from "../src/link.js";
import { createLogger } from "../src/log.js";
import { FakeSowel, GATE, LIGHT, SHUTTER, TOKEN, until } from "./helpers.js";

let sowel: FakeSowel;
let link: Link;
let logs: string[];

async function start(token = TOKEN) {
  logs = [];
  link = new Link({ url: sowel.url, token, log: createLogger((l) => logs.push(l)) });
}

beforeEach(async () => {
  sowel = await new FakeSowel().start();
});
afterEach(async () => {
  await link?.close();
  await sowel.stop();
});

describe("what Sowel gives", () => {
  it("is loaded on connection: equipments, zone names, kinds and intents", async () => {
    sowel.list = [LIGHT, SHUTTER, GATE, { ...LIGHT, id: "p", name: "Prise", kind: "plug" }];
    sowel.state(SHUTTER.id, { position: 40 });
    await start();
    await until(() => link.online);
    expect([...link.equipments!.values()].map((e) => [e.name, e.zone, e.kind, e.position, e.openRefused, e.capable])).toEqual([
      ["Lampe", "Salon", "light", false, false, true],
      ["Volet", "Salon", "cover", true, false, true],
      ["Portail", "Dehors", "gate", false, true, true],
      ["Prise", "Salon", "plug", false, false, true],
    ]);
    expect(link.states.get(SHUTTER.id)).toEqual({ reachable: true, on: null, position: 40, gate: null });
    expect(sowel.handshakes).toEqual([`Bearer ${TOKEN}`]);
    expect(sowel.subscribed.size).toBe(1);
  });

  it("offers a kind only when the intents cover it, and knows an equipment whose intents went away", async () => {
    sowel.list = [LIGHT, SHUTTER];
    sowel.setCapable(SHUTTER.id, false);
    await start();
    await until(() => link.online);
    expect(link.equipments!.get(SHUTTER.id)).toMatchObject({ kind: "cover", capable: false });
    expect(link.states.get(SHUTTER.id)!.reachable).toBe(false);
    sowel.setCapable(SHUTTER.id, true);
    await until(() => link.equipments!.get(SHUTTER.id)!.capable);
    expect(link.states.get(SHUTTER.id)!.reachable).toBe(true);
  });

  it("ignores types it has no Matter device for, and junk", async () => {
    sowel.list = [LIGHT];
    await start();
    await until(() => link.online);
    const raw = sowel as unknown as { equipment: (e: unknown) => object };
    const original = raw.equipment.bind(sowel);
    raw.equipment = (e) => ({ ...original(e), type: "sensor" });
    sowel.equipments([LIGHT]);
    await until(() => link.equipments!.size === 0);
  });

  it("follows events: state, reachability, removal", async () => {
    sowel.list = [LIGHT, GATE];
    await start();
    await until(() => link.online);
    sowel.state(LIGHT.id, { reachable: true, on: true });
    await until(() => link.states.get(LIGHT.id)!.on === true);
    sowel.state(GATE.id, { reachable: true, gate: "open" });
    await until(() => link.states.get(GATE.id)!.gate === "open");
    sowel.state(LIGHT.id, { reachable: false, on: true });
    await until(() => !link.states.get(LIGHT.id)!.reachable);
    sowel.equipments([GATE]);
    await until(() => !link.equipments!.has(LIGHT.id));
  });
});

describe("the token on an order", () => {
  it("a 401 marks it refused AND drops the socket: the reconnect re-checks and clears it", async () => {
    sowel.list = [LIGHT];
    await start();
    await until(() => link.online);
    sowel.respond = () => ({ status: 401, body: { error: "Unauthorized" } });
    expect(await link.send(LIGHT.id, "on")).toMatchObject({ success: false });
    expect(link.refused).toBe(true);
    await until(() => !link.online, 5000, "socket dropped");
    await until(() => link.online && !link.refused, 20000, "re-checked");
    expect(sowel.handshakes.length).toBe(2);
  }, 30000);

  it("a 403 is the token's fault only when the body says token_scope", async () => {
    sowel.list = [LIGHT];
    await start();
    await until(() => link.online);
    sowel.respond = () => ({ status: 403, body: { error: "Forbidden" } });
    expect(await link.send(LIGHT.id, "on")).toMatchObject({ success: false });
    expect(link.refused).toBe(false);
    expect(link.online).toBe(true);
    sowel.respond = () => ({ status: 403, body: { code: "token_scope" } });
    await link.send(LIGHT.id, "on");
    expect(link.refused).toBe(true);
  });
});

describe("the socket", () => {
  it("an equipment removed while the list is being read stays removed", async () => {
    sowel.list = [LIGHT, SHUTTER];
    await start();
    await until(() => link.online);
    let release!: () => void;
    sowel.holdList = new Promise<void>((r) => (release = r));
    const before = sowel.listRequests;
    sowel.equipments([LIGHT, SHUTTER]); // Sowel says something changed: the list is read again
    await until(() => sowel.listRequests > before, 5000, "list requested");
    sowel.remove(SHUTTER.id); // while that (stale) answer is on its way
    await until(() => !link.equipments!.has(SHUTTER.id), 5000, "removed");
    sowel.holdList = null;
    release();
    await until(() => sowel.listRequests >= before + 2, 5000, "read once more");
    await new Promise((r) => setTimeout(r, 200));
    expect(link.equipments!.has(SHUTTER.id)).toBe(false);
  });

  it("a socket that stops answering pings is dropped and replaced", async () => {
    sowel.list = [LIGHT];
    await start();
    await link.close();
    link = new Link({ url: sowel.url, token: TOKEN, log: createLogger(() => {}), pingMs: 50, pongMs: 50 });
    await until(() => link.online);
    sowel.mute = true;
    await until(() => sowel.handshakes.length >= 3, 8000, "reconnected after the silence");
  });
});

describe("on/off reading", () => {
  it("a light with several channels is on when any channel is", async () => {
    sowel.list = [LIGHT];
    const raw = sowel as unknown as { equipment: (e: unknown) => object };
    const original = raw.equipment.bind(sowel);
    raw.equipment = (e) => ({
      ...original(e),
      dataBindings: [
        { alias: "l1", category: "light_state", value: "OFF" },
        { alias: "l2", category: "light_state", value: "ON" },
      ],
    });
    await start();
    await until(() => link.online);
    expect(link.states.get(LIGHT.id)!.on).toBe(true);
  });
});

describe("the token", () => {
  it("a refused token makes everything unreachable, says so, and never appears in a log", async () => {
    sowel.list = [LIGHT];
    await start("swa_wrong-token-value");
    await until(() => link.refused, 8000, "refused");
    expect(link.online).toBe(false);
    expect(link.unreachableReason(LIGHT.id)).toMatch(/token/);
    expect(await link.send(LIGHT.id, "on")).toMatchObject({ success: false });
    expect(sowel.intents).toEqual([]);
    expect(logs.join("\n")).not.toContain("swa_wrong-token-value");
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("Sowel offline is not a refused token, and both clear when Sowel answers", async () => {
    sowel.list = [LIGHT];
    await start();
    await until(() => link.online);
    await sowel.cut();
    await until(() => !link.online);
    expect(link.refused).toBe(false);
    expect(link.unreachableReason(LIGHT.id)).toBe("Sowel is offline");
    await sowel.restore();
    await until(() => link.online, 15000, "back");
  }, 30000);
});
