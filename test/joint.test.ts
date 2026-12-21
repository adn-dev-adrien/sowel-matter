import "../src/matter-config.js";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { OnOffClient } from "@matter/main/behaviors/on-off";
import { WindowCoveringClient } from "@matter/main/behaviors/window-covering";
import { expect, it } from "vitest";
import { Bridge } from "../src/bridge.js";
import { loadOrCreateCodes } from "../src/codes.js";
import { ConfigStore } from "../src/config.js";
import { Link } from "../src/link.js";
import { createLogger } from "../src/log.js";
import { Service } from "../src/service.js";
import { createController, endpointOf } from "./controller.js";
import { freeUdpPort, rmDir, TestBroker, until } from "./helpers.js";

// The two halves together: this service and the real recipe bundle, from a sibling checkout
// (`npm run build` there first). Skipped when it is not there, as in CI.
const recipeDir = resolve(process.env.SOWEL_RECIPE_DIR ?? "../sowel-recipe-matter");
const bundle = join(recipeDir, "dist/index.js");

it.skipIf(!existsSync(bundle))("command → order → state, through both halves", async () => {
  const load = (p: string) => import(/* @vite-ignore */ pathToFileURL(p).href);
  const { createRecipe } = await load(bundle);
  const { makeSowel, lamp, gate, shutter } = await load(join(recipeDir, "src/harness.ts"));
  const sowel = makeSowel([lamp(), shutter(), gate("closed", { requireConfirmation: true })]);
  const FEEDBACK: Record<string, string> = { state: "state", level: "level_state" };
  sowel.ctx.dispatchOrder.mockImplementation(async (id: string, alias: string, value: unknown) => {
    sowel.orders.push({ id, alias, value });
    if (FEEDBACK[alias]) sowel.set(id, FEEDBACK[alias], value);
    return { success: true };
  });

  const dir = mkdtempSync(join(tmpdir(), "sowel-matter-joint-"));
  const broker = await new TestBroker().start();
  const log = createLogger(() => {});
  const start = () => createRecipe().createInstance({ mqtt_url: broker.url }, sowel.ctx);
  let recipe = start();
  const link = new Link({ url: broker.url, log });
  const port = await freeUdpPort();
  const bridge = new Bridge({ port, storageDir: join(dir, "matter"), orders: link, log });
  const service = new Service(link, bridge, new ConfigStore(dir, log), log);
  const ctl = await createController();
  try {
    await bridge.start();
    await until(() => link.equipments?.size === 3 && link.states.size === 3, 8000, "recipe data");
    for (const id of ["lamp", "shutter", "gate"]) service.update(id, { exposed: true, voiceName: null });
    await until(() => bridge.endpointNumber("gate") !== undefined, 8000, "endpoints");
    await service.openPairing();
    const peer = await ctl.commission(port, loadOrCreateCodes(`${dir}/matter`).passcode);
    const light = await endpointOf(peer, "OnOffLight");
    await endpointOf(peer, "WindowCovering");
    const covers = [...peer.endpoints].filter((e) => e.type.name.includes("WindowCovering"));
    const cmd = (e: unknown, c: unknown) => (e as typeof light).commandsOf(c);
    const onOff = () => light.state.onOff!.onOff;
    const reachable = () => light.state.bridgedDeviceBasicInformation!.reachable;
    const last = () => sowel.orders.at(-1);
    await until(() => reachable() === true, 15000, "reachable");

    await cmd(light, OnOffClient).on!();
    await cmd(light, OnOffClient).on!();
    expect(sowel.orders).toEqual([
      { id: "lamp", alias: "state", value: "ON" },
      { id: "lamp", alias: "state", value: "ON" },
    ]);
    await until(() => onOff() === true, 15000, "on");
    await cmd(light, OnOffClient).toggle!();
    expect(last()).toEqual({ id: "lamp", alias: "state", value: "OFF" });

    // Wall button: the state follows, nothing goes back.
    await until(() => onOff() === false, 15000, "off");
    const before = sowel.orders.length;
    sowel.set("lamp", "state", "ON");
    await until(() => onOff() === true, 15000, "wall button");
    expect(sowel.orders.length).toBe(before);

    await cmd(covers[0], WindowCoveringClient).goToLiftPercentage!({ liftPercent100thsValue: 6000 });
    expect(last()).toEqual({ id: "shutter", alias: "level", value: 40 });

    // Gate: opening is refused by the confirmation, then allowed once, then locked.
    await expect(cmd(covers[1], WindowCoveringClient).upOrOpen!()).rejects.toThrow();
    sowel.eqs.get("gate").requireConfirmation = false;
    sowel.emit("equipment.updated");
    await cmd(covers[1], WindowCoveringClient).upOrOpen!();
    expect(last()).toMatchObject({ id: "gate", alias: "pulse" });
    sowel.set("gate", "state", "open");
    const impulses = sowel.orders.length;
    await expect(cmd(covers[1], WindowCoveringClient).downOrClose!()).rejects.toThrow();
    expect(sowel.orders.length).toBe(impulses);

    // Sowel stops: unreachable, commands fail and are not replayed when it is back.
    recipe.stop();
    await until(() => reachable() === false, 15000, "unreachable");
    await expect(cmd(light, OnOffClient).off!()).rejects.toThrow();
    recipe = start();
    await until(() => reachable() === true, 15000, "back");
    expect(sowel.orders.length).toBe(impulses);
  } finally {
    recipe.stop();
    await ctl.close();
    await link.close();
    await bridge.stop();
    await broker.stop();
    rmDir(dir);
  }
}, 60_000);
