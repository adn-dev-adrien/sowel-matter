import "../src/matter-config.js";
import { OnOffClient } from "@matter/main/behaviors/on-off";
import { WindowCoveringClient } from "@matter/main/behaviors/window-covering";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadOrCreateCodes } from "../src/codes.js";
import { createController, endpointOf } from "./controller.js";
import { GATE, LIGHT, rmDir, SHUTTER, startStack, until, type Stack } from "./helpers.js";

type Ep = Awaited<ReturnType<typeof endpointOf>>;

let s: Stack;
let ctl: Awaited<ReturnType<typeof createController>>;
let light: Ep;
let shutter: Ep;
let gate: Ep;

const commands = (ep: Ep, client: unknown) => ep.commandsOf(client);
const sent = () => s.recipe.orders.map((o) => o.payload.command);
const reachable = (ep: Ep) => (ep.state.bridgedDeviceBasicInformation as { reachable: boolean }).reachable;
const onOff = () => (light.state.onOff as { onOff: boolean }).onOff;
const lift = (ep: Ep) => (ep.state.windowCovering as { currentPositionLiftPercent100ths: number | null }).currentPositionLiftPercent100ths;

async function reachableAll() {
  await s.recipe.online();
  await s.recipe.state(LIGHT.id, { reachable: true, on: false });
  await s.recipe.state(SHUTTER.id, { reachable: true, position: 100 });
  await s.recipe.state(GATE.id, { reachable: true, gate: "closed" });
  await until(() => reachable(light) && reachable(shutter) && reachable(gate), 8000, "all reachable");
  // Let the bridge finish mirroring these states: a late mirror would undo what a test sets.
  await until(() => !onOff() && lift(shutter) === 0 && lift(gate) === 10000, 8000, "states mirrored");
}

beforeAll(async () => {
  s = await startStack();
  await s.recipe.equipments([LIGHT, SHUTTER, GATE]);
  for (const e of [LIGHT, SHUTTER, GATE]) await s.recipe.state(e.id, { reachable: true });
  await until(() => s.link.equipments?.size === 3 && s.link.states.size === 3, 8000, "recipe data");
  for (const e of [LIGHT, SHUTTER, GATE]) s.service.update(e.id, { exposed: true, voiceName: null });
  await until(() => [LIGHT, SHUTTER, GATE].every((e) => s.bridge.endpointNumber(e.id) !== undefined), 8000, "endpoints");
  ctl = await createController();
  await s.service.openPairing();
  const peer = await ctl.commission(s.matterPort, loadOrCreateCodes(`${s.dir}/matter`).passcode);
  light = await endpointOf(peer, "OnOffLight");
  shutter = await endpointOf(peer, "WindowCovering");
  gate = [...peer.endpoints].filter((e) => e.type.name.includes("WindowCovering"))[1] as unknown as Ep;
  // the controller's subscription is live once it hears a change
  await s.recipe.state(LIGHT.id, { reachable: true, on: true });
  await until(() => onOff(), 15000, "subscription");
  await s.recipe.state(LIGHT.id, { reachable: true, on: false });
  await until(() => !onOff(), 15000, "subscription");
});

afterAll(async () => {
  await ctl?.close();
  await s?.stop();
  if (s) rmDir(s.dir);
});

beforeEach(async () => {
  s.recipe.orders.length = 0;
  s.recipe.respond = () => ({ success: true });
  await reachableAll();
});

describe("lights and plugs: explicit orders only (FR1)", () => {
  it("On twice sends two `on`; the lamp stays on", async () => {
    await commands(light, OnOffClient).on!();
    await commands(light, OnOffClient).on!();
    expect(sent()).toEqual(["on", "on"]);
    await until(() => onOff()); // the controller hears the new state through its subscription
  });

  it("Toggle while the recipe says on sends `off`", async () => {
    await s.recipe.state(LIGHT.id, { reachable: true, on: true });
    await until(() => onOff());
    await commands(light, OnOffClient).toggle!();
    expect(sent()).toEqual(["off"]);
  });

  it("Toggle while the state is unknown counts as off and sends `on`", async () => {
    await s.recipe.state(LIGHT.id, { reachable: true, on: true });
    await until(() => onOff());
    await s.recipe.state(LIGHT.id, { reachable: true, on: null });
    await until(() => !onOff());
    await commands(light, OnOffClient).toggle!();
    expect(sent()).toEqual(["on"]);
  });

  it("Toggle right after a confirmed On sends `off`, before the recipe has reported the new state", async () => {
    await commands(light, OnOffClient).on!();
    await commands(light, OnOffClient).toggle!();
    expect(sent()).toEqual(["on", "off"]);
  });

  it("no message ever carries a toggle, and orders are QoS 0, never retained", async () => {
    await commands(light, OnOffClient).on!();
    await commands(light, OnOffClient).toggle!();
    await commands(light, OnOffClient).off!();
    expect(s.recipe.orders.length).toBe(3);
    for (const o of s.recipe.orders) {
      expect(o.payload.command).toMatch(/^(on|off)$/);
      expect(o.qos).toBe(0);
      expect(o.retained).toBe(false);
    }
  });

  it("a state message updates the attribute and sends no command", async () => {
    await s.recipe.state(LIGHT.id, { reachable: true, on: true });
    await until(() => onOff());
    await s.recipe.state(LIGHT.id, { reachable: true, on: false });
    await until(() => !onOff());
    expect(sent()).toEqual([]);
  });
});

describe("failures (FR3)", () => {
  it("success:false is a Matter failure and the attribute does not move", async () => {
    s.recipe.respond = () => ({ success: false, error: "refused" });
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    expect(sent()).toEqual(["on"]);
    expect(onOff()).toBe(false);
  });

  it("no response in 5 s is a failure, and a late response changes nothing", async () => {
    s.recipe.respond = () => null;
    const t = Date.now();
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    expect(Date.now() - t).toBeGreaterThanOrEqual(4900);
    s.recipe.respondLate(LIGHT.id, s.recipe.orders[0]!.payload.tx);
    s.recipe.respondLate(LIGHT.id, 424242); // unknown tx
    await new Promise((r) => setTimeout(r, 200));
    expect(onOff()).toBe(false);
  }, 15000);

  it("an unreachable equipment fails at once and sends nothing", async () => {
    await s.recipe.state(LIGHT.id, { reachable: false });
    await until(() => !reachable(light));
    const t = Date.now();
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(1500);
    expect(sent()).toEqual([]);
  });

  it("recipe offline: every endpoint unreachable, orders fail at once; online again: real state", async () => {
    await s.recipe.offline();
    await until(() => !reachable(light) && !reachable(shutter) && !reachable(gate));
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    await expect(commands(gate, WindowCoveringClient).downOrClose!()).rejects.toThrow();
    expect(sent()).toEqual([]);

    await s.recipe.online();
    await until(() => reachable(light) && reachable(shutter) && reachable(gate));
    await commands(light, OnOffClient).on!();
    expect(sent()).toEqual(["on"]);
  });

  it("broker down: orders fail at once, nothing is sent now or when it comes back", async () => {
    await s.broker.cut();
    await until(() => !s.link.brokerUp, 8000, "link down");
    await until(() => !reachable(light), 8000, "unreachable");
    const t = Date.now();
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(1500);

    await s.broker.restore();
    await until(() => s.link.brokerUp && s.recipe.connected, 15000, "reconnection");
    await s.recipe.online();
    await until(() => reachable(light), 8000, "reachable again");
    expect(sent()).toEqual([]);
  }, 40000);
});

describe("covers and gates", () => {
  it("open / close / stop are explicit commands", async () => {
    await commands(shutter, WindowCoveringClient).upOrOpen!();
    await commands(shutter, WindowCoveringClient).downOrClose!();
    await commands(shutter, WindowCoveringClient).stopMotion!();
    expect(sent()).toEqual(["open", "close", "stop"]);
  });

  it("Matter position (hundredths, 0 = open) becomes 0-100 with 100 = open", async () => {
    await commands(shutter, WindowCoveringClient).goToLiftPercentage!({ liftPercent100thsValue: 3000 });
    expect(s.recipe.orders[0]!.payload).toMatchObject({ command: "position", position: 70 });
  });

  it("a reported position maps the other way", async () => {
    await s.recipe.state(SHUTTER.id, { reachable: true, position: 25 });
    await until(() => lift(shutter) === 7500);
    await s.recipe.state(SHUTTER.id, { reachable: true, position: 100 });
    await until(() => lift(shutter) === 0);
    expect(sent()).toEqual([]);
  });

  it("the gate state shows as open / closed / unknown, and the recipe's refusal is a Matter failure", async () => {
    await s.recipe.state(GATE.id, { reachable: true, gate: "open" });
    await until(() => lift(gate) === 0);
    await s.recipe.state(GATE.id, { reachable: true, gate: "closed" });
    await until(() => lift(gate) === 10000);
    await s.recipe.state(GATE.id, { reachable: true, gate: null });
    await until(() => lift(gate) === null);

    s.recipe.respond = (o) => (o.payload.command === "open" ? { success: false, error: "confirmation required" } : { success: true });
    await expect(commands(gate, WindowCoveringClient).upOrOpen!()).rejects.toThrow();
    await commands(gate, WindowCoveringClient).downOrClose!();
    expect(sent()).toEqual(["open", "close"]);
  });
});
