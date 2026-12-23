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
const sent = () => s.sowel.intents.map((o) => o.intent);
const reachable = (ep: Ep) => (ep.state.bridgedDeviceBasicInformation as { reachable: boolean }).reachable;
const onOff = () => (light.state.onOff as { onOff: boolean }).onOff;
const lift = (ep: Ep) => (ep.state.windowCovering as { currentPositionLiftPercent100ths: number | null }).currentPositionLiftPercent100ths;

async function reachableAll() {
  await s.sowel.state(LIGHT.id, { reachable: true, on: false });
  await s.sowel.state(SHUTTER.id, { reachable: true, position: 100 });
  await s.sowel.state(GATE.id, { reachable: true, gate: "closed" });
  await until(() => reachable(light) && reachable(shutter) && reachable(gate), 8000, "all reachable");
  // Let the bridge finish mirroring these states: a late mirror would undo what a test sets.
  await until(() => !onOff() && lift(shutter) === 0 && lift(gate) === 10000, 8000, "states mirrored");
}

beforeAll(async () => {
  s = await startStack();
  await s.sowel.equipments([LIGHT, SHUTTER, GATE]);
  for (const e of [LIGHT, SHUTTER, GATE]) await s.sowel.state(e.id, { reachable: true });
  await until(() => s.link.equipments?.size === 3 && s.link.states.size === 3, 8000, "Sowel data");
  for (const e of [LIGHT, SHUTTER, GATE]) s.service.update(e.id, { exposed: true, voiceName: null });
  await until(() => [LIGHT, SHUTTER, GATE].every((e) => s.bridge.endpointNumber(e.id) !== undefined), 8000, "endpoints");
  ctl = await createController();
  await s.service.openPairing();
  const peer = await ctl.commission(s.matterPort, loadOrCreateCodes(`${s.dir}/matter`).passcode);
  light = await endpointOf(peer, "OnOffLight");
  shutter = await endpointOf(peer, "WindowCovering");
  gate = [...peer.endpoints].filter((e) => e.type.name.includes("WindowCovering"))[1] as unknown as Ep;
  // the controller's subscription is live once it hears a change
  await s.sowel.state(LIGHT.id, { reachable: true, on: true });
  await until(() => onOff(), 15000, "subscription");
  await s.sowel.state(LIGHT.id, { reachable: true, on: false });
  await until(() => !onOff(), 15000, "subscription");
});

afterAll(async () => {
  await ctl?.close();
  await s?.stop();
  if (s) rmDir(s.dir);
});

beforeEach(async () => {
  s.sowel.intents.length = 0;
  s.sowel.respond = () => ({ body: { result: "sent", orders: [] } });
  await reachableAll();
});

describe("lights and plugs: intents only (FR1)", () => {
  it("On twice sends two `turn_on`; the lamp stays on", async () => {
    await commands(light, OnOffClient).on!();
    await commands(light, OnOffClient).on!();
    expect(sent()).toEqual(["turn_on", "turn_on"]);
    await until(() => onOff()); // the controller hears the new state through its subscription
  });

  it("Toggle is the `toggle` intent, whatever Sowel last said", async () => {
    await s.sowel.state(LIGHT.id, { reachable: true, on: true });
    await until(() => onOff());
    await commands(light, OnOffClient).toggle!();
    await s.sowel.state(LIGHT.id, { reachable: true, on: null });
    await until(() => !onOff());
    await commands(light, OnOffClient).toggle!();
    expect(sent()).toEqual(["toggle", "toggle"]);
  });

  it("Off sends `turn_off`", async () => {
    await commands(light, OnOffClient).off!();
    expect(sent()).toEqual(["turn_off"]);
  });

  it("a request is the intent and nothing else: no alias, no order value, no value without a position, and the token", async () => {
    await commands(light, OnOffClient).on!();
    await commands(light, OnOffClient).toggle!();
    await commands(light, OnOffClient).off!();
    expect(s.sowel.intents.length).toBe(3);
    for (const i of s.sowel.intents) {
      expect(i.keys).toEqual(["intent"]);
      expect(i.auth).toBe("Bearer swa_test-token");
    }
  });

  it("a state event updates the attribute and sends no command", async () => {
    await s.sowel.state(LIGHT.id, { reachable: true, on: true });
    await until(() => onOff());
    await s.sowel.state(LIGHT.id, { reachable: true, on: false });
    await until(() => !onOff());
    expect(sent()).toEqual([]);
  });
});

describe("failures (FR2)", () => {
  it("`refused` is a Matter failure, the reason is logged, the attribute does not move, nothing is retried", async () => {
    s.sowel.respond = () => ({ body: { result: "refused", reason: "impulse_lock" } });
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    expect(sent()).toEqual(["turn_on"]);
    expect(onOff()).toBe(false);
    expect(s.logs.join("\n")).toContain("impulse_lock");
  });

  it("`failed` and a plain HTTP error are Matter failures; `noop` is a success", async () => {
    s.sowel.respond = () => ({ body: { result: "failed", reason: "unreachable", orders: [] } });
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    s.sowel.respond = () => ({ status: 500, body: { error: "boom" } });
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    s.sowel.respond = () => ({ body: { result: "noop" } });
    await commands(light, OnOffClient).on!();
    expect(sent()).toEqual(["turn_on", "turn_on", "turn_on"]);
  });

  it("no answer in 5 s is a failure, and nothing is sent again", async () => {
    s.sowel.respond = () => null;
    const t = Date.now();
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    expect(Date.now() - t).toBeGreaterThanOrEqual(4900);
    await new Promise((r) => setTimeout(r, 300));
    expect(sent()).toEqual(["turn_on"]);
    expect(onOff()).toBe(false);
  }, 15000);

  it("an unreachable equipment fails at once and sends nothing", async () => {
    await s.sowel.state(LIGHT.id, { reachable: false });
    await until(() => !reachable(light));
    const t = Date.now();
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(1500);
    expect(sent()).toEqual([]);
  });

  it("an equipment Sowel stops offering intents for is unreachable, and keeps its endpoint", async () => {
    const before = s.bridge.endpointNumber(LIGHT.id);
    s.sowel.setCapable(LIGHT.id, false);
    await until(() => !reachable(light));
    expect(s.bridge.endpointNumber(LIGHT.id)).toBe(before);
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    expect(sent()).toEqual([]);
    s.sowel.setCapable(LIGHT.id, true);
    await until(() => reachable(light));
    await commands(light, OnOffClient).on!();
    expect(sent()).toEqual(["turn_on"]);
  });

  it("Sowel down: every endpoint unreachable, orders fail at once, nothing is sent now or when it comes back", async () => {
    await s.sowel.cut();
    await until(() => !s.link.online, 8000, "link down");
    await until(() => !reachable(light) && !reachable(shutter) && !reachable(gate), 8000, "unreachable");
    const t = Date.now();
    await expect(commands(light, OnOffClient).on!()).rejects.toThrow();
    await expect(commands(gate, WindowCoveringClient).downOrClose!()).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(1500);

    await s.sowel.restore();
    await until(() => reachable(light) && reachable(shutter) && reachable(gate), 15000, "reachable again with the real state");
    expect(sent()).toEqual([]);
    await commands(light, OnOffClient).on!();
    expect(sent()).toEqual(["turn_on"]);
  }, 40000);
});

describe("covers and gates", () => {
  it("a gate driven by position: the ends become open / close, anything else is a Matter failure with no request", async () => {
    await commands(gate, WindowCoveringClient).goToLiftPercentage!({ liftPercent100thsValue: 0 });
    await commands(gate, WindowCoveringClient).goToLiftPercentage!({ liftPercent100thsValue: 10000 });
    expect(sent()).toEqual(["open", "close"]);
    await expect(commands(gate, WindowCoveringClient).goToLiftPercentage!({ liftPercent100thsValue: 5000 })).rejects.toThrow();
    await expect(commands(gate, WindowCoveringClient).stopMotion!()).rejects.toThrow();
    expect(sent()).toEqual(["open", "close"]);
  });

  it("open / close / stop are explicit commands", async () => {
    await commands(shutter, WindowCoveringClient).upOrOpen!();
    await commands(shutter, WindowCoveringClient).downOrClose!();
    await commands(shutter, WindowCoveringClient).stopMotion!();
    expect(sent()).toEqual(["open", "close", "stop"]);
  });

  it("Matter position (hundredths, 0 = open) becomes 0-100 with 100 = open", async () => {
    await commands(shutter, WindowCoveringClient).goToLiftPercentage!({ liftPercent100thsValue: 3000 });
    expect(s.sowel.intents[0]).toMatchObject({ intent: "set_position", value: 70, keys: ["intent", "value"] });
  });

  it("a reported position maps the other way", async () => {
    await s.sowel.state(SHUTTER.id, { reachable: true, position: 25 });
    await until(() => lift(shutter) === 7500);
    await s.sowel.state(SHUTTER.id, { reachable: true, position: 100 });
    await until(() => lift(shutter) === 0);
    expect(sent()).toEqual([]);
  });

  it("the gate state shows as open / closed / unknown, and Sowel's refusal is a Matter failure", async () => {
    await s.sowel.state(GATE.id, { reachable: true, gate: "open" });
    await until(() => lift(gate) === 0);
    await s.sowel.state(GATE.id, { reachable: true, gate: "closed" });
    await until(() => lift(gate) === 10000);
    await s.sowel.state(GATE.id, { reachable: true, gate: null });
    await until(() => lift(gate) === null);

    s.sowel.respond = (o) => (o.intent === "open" ? { body: { result: "refused", reason: "confirmation_required" } } : { body: { result: "sent", orders: [] } });
    await expect(commands(gate, WindowCoveringClient).upOrOpen!()).rejects.toThrow();
    await commands(gate, WindowCoveringClient).downOrClose!();
    expect(sent()).toEqual(["open", "close"]);
  });
});
