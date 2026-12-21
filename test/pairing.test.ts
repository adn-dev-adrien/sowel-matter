import "../src/matter-config.js";
import { OnOffClient } from "@matter/main/behaviors/on-off";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateCodes } from "../src/codes.js";
import { createController, endpointOf } from "./controller.js";
import { LIGHT, rmDir, startStack, until, type Stack } from "./helpers.js";

let stack: Stack | undefined;
const controllers: Awaited<ReturnType<typeof createController>>[] = [];
afterEach(async () => {
  for (const c of controllers.splice(0)) await c.close();
  await stack?.stop();
  if (stack) rmDir(stack.dir);
  stack = undefined;
});

const controller = async () => {
  const c = await createController();
  controllers.push(c);
  return c;
};
const codesOf = (s: Stack) => loadOrCreateCodes(`${s.dir}/matter`);

describe("pairing window (FR9b)", () => {
  it("closed at first boot: nothing served, nothing announced, the right code is refused; open: all three flip", async () => {
    stack = await startStack();
    const codes = codesOf(stack);
    const ctl = await controller();

    expect(stack.service.view().pairing).toEqual({ open: false });
    expect(JSON.stringify(stack.service.view())).not.toMatch(/MT:|manualCode|qrSvg/);
    expect(await ctl.discover(codes.discriminator)).toBe(0);
    await expect(ctl.commission(stack.matterPort, codes.passcode, 5000)).rejects.toThrow();
    expect(stack.bridge.paired).toBe(false);

    await stack.service.openPairing();
    const open = stack.service.view().pairing;
    expect(open.open).toBe(true);
    expect(open.manualCode).toMatch(/^\d{11}$/);
    expect(open.qrSvg).toContain("<svg");
    expect(open.secondsLeft).toBeGreaterThan(590);
    expect(await (await controller()).discover(codes.discriminator)).toBe(1);

    await ctl.commission(stack.matterPort, codes.passcode);
    await until(() => stack!.bridge.paired);
    // closes as soon as an assistant is paired
    await until(() => !stack!.service.view().pairing.open);
    expect(stack.service.view().paired).toBe(true);
    expect(await (await controller()).discover(codes.discriminator)).toBe(0);
  });

  it("closed by hand: closed again, not announced, refused", async () => {
    stack = await startStack();
    const codes = codesOf(stack);
    await stack.service.openPairing();
    await stack.service.closePairing();
    expect(stack.service.view().pairing).toEqual({ open: false });
    const ctl = await controller();
    expect(await ctl.discover(codes.discriminator)).toBe(0);
    await expect(ctl.commission(stack.matterPort, codes.passcode, 5000)).rejects.toThrow();
  });

  it("closes by itself when the window expires", async () => {
    stack = await startStack({ pairingWindowMs: 1500 });
    const codes = codesOf(stack);
    await stack.service.openPairing();
    expect(stack.service.view().pairing.open).toBe(true);
    await until(() => !stack!.service.view().pairing.open, 6000, "expiry");
    const ctl = await controller();
    expect(await ctl.discover(codes.discriminator)).toBe(0);
    await expect(ctl.commission(stack.matterPort, codes.passcode, 5000)).rejects.toThrow();
  });

  it("a restart closes it, whether or not the bridge is paired", async () => {
    stack = await startStack();
    await stack.service.openPairing();
    expect(stack.service.view().pairing.open).toBe(true);
    const dir = stack.dir;
    const first = stack;
    await first.stop();

    stack = await startStack({ dir });
    expect(stack.service.view().pairing).toEqual({ open: false });
    const codes = codesOf(stack);
    const ctl = await controller();
    await expect(ctl.commission(stack.matterPort, codes.passcode, 5000)).rejects.toThrow();

    await stack.service.openPairing();
    await ctl.commission(stack.matterPort, codes.passcode);
    await until(() => stack!.bridge.paired && !stack!.service.view().pairing.open);
    await stack.stop();

    stack = await startStack({ dir });
    expect(stack.service.view().paired).toBe(true);
    expect(stack.service.view().pairing).toEqual({ open: false });
  });

  it("a second assistant pairs through the same button, and the first keeps working through the window", async () => {
    stack = await startStack();
    await stack.recipe.equipments([LIGHT]);
    await stack.recipe.state(LIGHT.id, { reachable: true, on: false });
    await until(() => stack!.link.equipments !== null && stack!.link.states.size === 1);
    stack.service.update(LIGHT.id, { exposed: true, voiceName: null });
    const codes = codesOf(stack);

    const first = await controller();
    await stack.service.openPairing();
    const peer = await first.commission(stack.matterPort, codes.passcode);
    await until(() => stack!.bridge.paired && !stack!.service.view().pairing.open);
    const light = await endpointOf(peer, "OnOffLight");

    // closed, paired: a second controller with the right code is refused
    const second = await controller();
    await expect(second.commission(stack.matterPort, codes.passcode, 5000)).rejects.toThrow();

    await stack.service.openPairing();
    await light.commandsOf(OnOffClient).on!(); // the paired one is unaffected by the open window
    await second.commission(stack.matterPort, codes.passcode);
    await until(() => !stack!.service.view().pairing.open);
    await light.commandsOf(OnOffClient).off!();
    expect(stack.recipe.orders.map((o) => o.payload.command)).toEqual(["on", "off"]);
  });

  it("after the last assistant removes the bridge, the equipments keep their current name and state", async () => {
    stack = await startStack();
    const s = stack;
    await s.recipe.equipments([LIGHT]);
    await until(() => s.link.equipments !== null);
    s.service.update(LIGHT.id, { exposed: true, voiceName: null }); // created unreachable, under its first name
    await until(() => s.bridge.endpointNumber(LIGHT.id) !== undefined);
    await s.recipe.state(LIGHT.id, { reachable: true, on: true });
    s.service.update(LIGHT.id, { exposed: true, voiceName: "Bureau" });
    const read = async () => {
      const ctl = await controller();
      await s.service.openPairing();
      const peer = await ctl.commission(s.matterPort, codesOf(s).passcode);
      const light = await endpointOf(peer, "OnOffLight");
      const info = () => light.state.bridgedDeviceBasicInformation!;
      await until(() => info().reachable === true && info().nodeLabel === "Bureau" && light.state.onOff!.onOff === true, 8000, "current values");
      return peer;
    };
    const peer = await read();
    await peer.decommission();
    await until(() => !s.bridge.paired, 8000, "unpaired");
    expect(s.service.view().pairing).toEqual({ open: false });
    await read();
  });

  it("reset: unpaired, closed, new codes; the old controller is out", async () => {
    stack = await startStack();
    const before = codesOf(stack);
    const ctl = await controller();
    await stack.service.openPairing();
    await ctl.commission(stack.matterPort, before.passcode);
    await until(() => stack!.bridge.paired);

    await stack.service.reset();
    expect(stack.service.view().paired).toBe(false);
    expect(stack.service.view().pairing).toEqual({ open: false });
    const after = codesOf(stack);
    expect(after).not.toEqual(before);
    const other = await controller();
    await expect(other.commission(stack.matterPort, after.passcode, 5000)).rejects.toThrow();
    await stack.service.openPairing();
    await other.commission(stack.matterPort, after.passcode);
  });

  it("never writes a pairing code to the logs", async () => {
    stack = await startStack();
    const codes = codesOf(stack);
    await stack.service.openPairing();
    const { manualCode } = stack.service.view().pairing;
    const ctl = await controller();
    await ctl.commission(stack.matterPort, codes.passcode);
    await until(() => stack!.bridge.paired);
    const text = stack.logs.join("\n");
    expect(text).not.toContain(String(codes.passcode));
    expect(text).not.toContain(manualCode!);
    expect(text).not.toMatch(/MT:|passcode|QR code/i);
  });
});
