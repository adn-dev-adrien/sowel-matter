import "../src/matter-config.js";
import { loopback } from "./setup.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as matter from "@matter/main";
import { NodeJsEnvironment } from "@matter/nodejs";

/**
 * A real matter.js controller, in its own environment and storage. `commission` reaches the bridge
 * at a known 127.0.0.1 address; `discover` looks for it on mDNS (loopback only, see setup.ts).
 */
export async function createController() {
  const dir = mkdtempSync(join(tmpdir(), "sowel-matter-ctl-"));
  const environment = NodeJsEnvironment();
  environment.vars.set("storage.path", dir);
  if (!process.env.CI && loopback()) environment.vars.set("mdns.networkInterface", loopback()!);
  const node = await matter.ServerNode.create(matter.ServerNode.RootEndpoint.with(matter.ControllerBehavior), {
    id: "controller",
    environment,
    network: { port: 0 },
    commissioning: { enabled: false },
    productDescription: { name: "Test controller", deviceType: 0x16 as never },
    basicInformation: { vendorName: "t", vendorId: matter.VendorId(0xfff1), productName: "t", productId: 1, serialNumber: "c", uniqueId: "c", nodeLabel: "c" },
  });
  await node.start();
  return {
    node,
    /** Resolves when commissioned; rejects when the bridge refuses or does not answer. */
    async commission(port: number, passcode: number, timeoutMs = 15000) {
      const peer = await node.peers.forDescriptor({
        addresses: [{ type: "udp", ip: "127.0.0.1", port }],
      } as never);
      await Promise.race([
        peer.commission({ passcode } as never),
        new Promise((_, no) => setTimeout(() => no(new Error("commissioning timed out")), timeoutMs)),
      ]);
      return peer;
    },
    /** How many commissionable bridges with this discriminator answer on mDNS within `ms`. */
    async discover(discriminator: number, ms = 3000): Promise<number> {
      const found = await node.peers.discover({ longDiscriminator: discriminator, timeout: matter.Millis(ms) } as never);
      return found.length;
    },
    async close() {
      await node.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The first endpoint of a commissioned peer whose device type name contains `name`, once it is known. */
export async function endpointOf(peer: Awaited<ReturnType<Awaited<ReturnType<typeof createController>>["commission"]>>, name: string) {
  const find = () => [...peer.endpoints].find((e) => e.type.name.includes(name));
  const end = Date.now() + 15000;
  while (!find() || !(find() as unknown as { state: { onOff?: unknown; windowCovering?: unknown } }).state) {
    if (Date.now() > end) throw new Error(`no ${name} endpoint on the peer`);
    await new Promise((r) => setTimeout(r, 25));
  }
  return find()! as unknown as {
    state: Record<string, Record<string, unknown>>;
    commandsOf(client: unknown): Record<string, (arg?: unknown) => Promise<unknown>>;
  };
}
