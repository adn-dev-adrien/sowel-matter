import "../src/matter-config.js";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ServiceError } from "../src/service.js";
import { GATE, LIGHT, rmDir, SHUTTER, startStack, until, type SimpleEquipment, type Stack } from "./helpers.js";

let stack: Stack | undefined;
afterEach(async () => {
  await stack?.stop();
  if (stack) rmDir(stack.dir);
  stack = undefined;
});

async function publish(s: Stack, list: SimpleEquipment[]) {
  await s.sowel.equipments(list);
  for (const e of list as { id: string }[]) await s.sowel.state(e.id, { reachable: true, on: false, position: 100 });
  await until(() => s.link.equipments?.size === list.length && list.every((e) => s.link.states.has((e as { id: string }).id)), 8000, "Sowel data");
}

const refusal = (fn: () => void): ServiceError => {
  try {
    fn();
  } catch (e) {
    return e as ServiceError;
  }
  throw new Error("not refused");
};
const label = (s: Stack, id: string) =>
  (s.bridge as unknown as { entries: Map<string, { bridged: { endpoint: { state: { bridgedDeviceBasicInformation: { nodeLabel: string } } } } }> })
    .entries.get(id)!.bridged.endpoint.state.bridgedDeviceBasicInformation.nodeLabel;

describe("names (FR6)", () => {
  it("refuses a voice name over 32 bytes, accents counting double", async () => {
    stack = await startStack();
    await publish(stack, [LIGHT]);
    expect(refusal(() => stack!.service.update(LIGHT.id, { exposed: true, voiceName: "é".repeat(17) })).code).toBe("name_too_long");
    expect(refusal(() => stack!.service.update(LIGHT.id, { exposed: true, voiceName: "a".repeat(33) })).code).toBe("name_too_long");
    stack.service.update(LIGHT.id, { exposed: true, voiceName: "é".repeat(16) });
    expect(stack.service.view().equipments[0]!.exposed).toBe(true);
  });

  it("refuses two exposed equipments with the same effective name, ignoring case and accents, and says who has it", async () => {
    stack = await startStack();
    await publish(stack, [LIGHT, { ...LIGHT, id: "11111111-aaaa-bbbb-cccc-0000000000f1", zone: "Cuisine" }, SHUTTER]);
    stack.service.update(LIGHT.id, { exposed: true, voiceName: "Lumière" });
    const e = refusal(() => stack!.service.update(SHUTTER.id, { exposed: true, voiceName: " LUMIERE " }));
    expect(e).toMatchObject({ status: 409, code: "name_taken", extra: { with: { name: "Lampe", zone: "Salon" } } });
    // by default the Sowel name is the voice name: the second "Lampe" is refused too
    stack.service.update("11111111-aaaa-bbbb-cccc-000000000001", { exposed: true, voiceName: null });
    expect(refusal(() => stack!.service.update("11111111-aaaa-bbbb-cccc-0000000000f1", { exposed: true, voiceName: null })).code).toBe("name_taken");
    // a hidden equipment does not hold its name
    stack.service.update(LIGHT.id, { exposed: false, voiceName: null });
    stack.service.update("11111111-aaaa-bbbb-cccc-0000000000f1", { exposed: true, voiceName: null });
  });

  it("refuses an unknown equipment", async () => {
    stack = await startStack();
    expect(refusal(() => stack!.service.update("nope", { exposed: true, voiceName: null })).status).toBe(404);
  });

  it("a rename in Sowel that creates a clash keeps both working and flags both", async () => {
    stack = await startStack();
    await publish(stack, [LIGHT, SHUTTER]);
    stack.service.update(LIGHT.id, { exposed: true, voiceName: null });
    stack.service.update(SHUTTER.id, { exposed: true, voiceName: null });
    await until(() => stack!.bridge.endpointNumber(LIGHT.id) !== undefined && stack!.bridge.endpointNumber(SHUTTER.id) !== undefined);
    await publish(stack, [LIGHT, { ...SHUTTER, name: "LAMPE" }]);
    await until(() => stack!.service.view().equipments.every((e) => e.conflictWith), 8000, "clash flagged");
    await until(() => stack!.bridge.endpointNumber(LIGHT.id) !== undefined && stack!.bridge.endpointNumber(SHUTTER.id) !== undefined);
    expect(stack.service.view().equipments.map((e) => e.conflictWith?.name).sort()).toEqual(["LAMPE", "Lampe"]);
  });
});

describe("stable identity (FR7) and startup (FR5)", () => {
  it("rename, hide then expose, and gone from Sowel keep the same endpoint numbers", async () => {
    stack = await startStack();
    await publish(stack, [LIGHT, SHUTTER]);
    stack.service.update(LIGHT.id, { exposed: true, voiceName: null });
    stack.service.update(SHUTTER.id, { exposed: true, voiceName: null });
    await until(() => stack!.bridge.endpointNumber(SHUTTER.id) !== undefined && stack!.bridge.endpointNumber(LIGHT.id) !== undefined);
    const numbers = [stack.bridge.endpointNumber(LIGHT.id), stack.bridge.endpointNumber(SHUTTER.id)];

    await publish(stack, [{ ...LIGHT, name: "Plafonnier" }, SHUTTER]);
    await until(() => label(stack!, LIGHT.id) === "Plafonnier", 8000, "new label");
    expect(stack.bridge.endpointNumber(LIGHT.id)).toBe(numbers[0]);

    stack.service.update(LIGHT.id, { exposed: false, voiceName: null });
    await until(() => stack!.bridge.endpointNumber(LIGHT.id) === undefined);
    stack.service.update(LIGHT.id, { exposed: true, voiceName: null });
    await until(() => stack!.bridge.endpointNumber(LIGHT.id) !== undefined);
    expect(stack.bridge.endpointNumber(LIGHT.id)).toBe(numbers[0]);

    // gone from Sowel: leaves the bridge, the settings stay, and it comes back as it was
    await publish(stack, [SHUTTER]);
    await until(() => stack!.bridge.endpointNumber(LIGHT.id) === undefined);
    expect(stack.config.entries.get(LIGHT.id)?.exposed).toBe(true);
    await publish(stack, [LIGHT, SHUTTER]);
    await until(() => stack!.bridge.endpointNumber(LIGHT.id) !== undefined);
    expect(stack.bridge.endpointNumber(LIGHT.id)).toBe(numbers[0]);
    expect(stack.bridge.endpointNumber(SHUTTER.id)).toBe(numbers[1]);
  });

  it("a restart brings the endpoints back at once, unreachable, before Sowel has been reached", async () => {
    stack = await startStack();
    await publish(stack, [LIGHT, GATE]);
    stack.service.update(LIGHT.id, { exposed: true, voiceName: "Salon" });
    stack.service.update(GATE.id, { exposed: true, voiceName: null });
    await until(() => stack!.bridge.endpointNumber(GATE.id) !== undefined && stack!.bridge.endpointNumber(LIGHT.id) !== undefined);
    const numbers = [stack.bridge.endpointNumber(LIGHT.id), stack.bridge.endpointNumber(GATE.id)];
    const dir = stack.dir;
    await stack.stop();

    stack = await startStack({ dir, sowelDown: true }); // Sowel is down: no list yet
    expect(stack.link.equipments).toBeNull();
    expect([stack.bridge.endpointNumber(LIGHT.id), stack.bridge.endpointNumber(GATE.id)]).toEqual(numbers);
    expect(label(stack, LIGHT.id)).toBe("Salon");
    expect(stack.service.view().equipments.every((e) => !e.reachable)).toBe(true);

    // Sowel comes back with a list without the gate: only then does it leave
    await stack.sowel.restore();
    await publish(stack, [LIGHT]);
    await until(() => stack!.bridge.endpointNumber(GATE.id) === undefined);
    expect(stack.bridge.endpointNumber(LIGHT.id)).toBe(numbers[0]);
  });
});

describe("config.json (FR8)", () => {
  it("is written atomically and read back", async () => {
    stack = await startStack();
    await publish(stack, [LIGHT]);
    stack.service.update(LIGHT.id, { exposed: true, voiceName: "Salon" });
    expect(readdirSync(stack.dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(JSON.parse(readFileSync(`${stack.dir}/config.json`, "utf-8")).equipments[LIGHT.id]).toMatchObject({ exposed: true, voiceName: "Salon", kind: "light" });
  });

  it("a write that fails on a rename in Sowel is logged, and the bridge follows the rename", async () => {
    stack = await startStack();
    const s = stack;
    await publish(s, [LIGHT]);
    s.service.update(LIGHT.id, { exposed: true, voiceName: null });
    await until(() => s.bridge.endpointNumber(LIGHT.id) !== undefined);
    s.config.save = () => {
      throw new Error("ENOSPC");
    };
    await publish(s, [{ ...LIGHT, name: "Renamed" }]);
    await until(() => label(s, LIGHT.id) === "Renamed");
    expect(s.logs.some((l) => l.includes("ENOSPC"))).toBe(true);
  });

  it("an unreadable file is kept aside, an error is logged and nothing is exposed", async () => {
    const dir = (await startStack().then(async (s) => (await s.stop(), s.dir)));
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/config.json`, "{ not json");
    stack = await startStack({ dir });
    expect(stack.config.entries.size).toBe(0);
    expect(readdirSync(dir).some((f) => f.startsWith("config.json.bad-"))).toBe(true);
    expect(stack.logs.some((l) => l.includes('"level":"error"') && l.includes("config.json"))).toBe(true);
    expect(stack.bridge.endpointNumber(LIGHT.id)).toBeUndefined();
  });
});
