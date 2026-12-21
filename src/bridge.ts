import { rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import type { Endpoint, ServerNode } from "@matter/main";
import { loadOrCreateCodes, qrSvg, writeNewCodes } from "./codes.js";
import { createBridgedEndpoint, type BridgedEndpoint, type Kind, type MirroredState } from "./endpoints.js";
import { errMessage, type Logger } from "./log.js";
import type { Orders } from "./orders.js";
import * as matter from "@matter/main";
import * as protocol from "@matter/main/protocol";
import { quietRootEndpoint, setupMatterJs } from "./runtime.js";

const PAIRING_WINDOW_MS = 10 * 60 * 1000;

/** What one exposed equipment must look like on the bridge right now. */
export interface Desired {
  id: string;
  kind: Kind;
  positionAware: boolean;
  label: string;
  reachable: boolean;
  state: MirroredState;
}

export interface PairingView {
  open: boolean;
  /** Epoch ms at which an open window closes. */
  until?: number;
  manualCode?: string;
  qrSvg?: string;
}

interface Entry {
  bridged: BridgedEndpoint;
  kind: Kind;
  positionAware: boolean;
}

export interface BridgeOptions {
  port: number;
  /** Where matter.js keeps the node (fabrics, keys, endpoint numbers) and the pairing codes. */
  storageDir: string;
  orders: Orders;
  log: Logger;
  /** How long a pairing window stays open; 10 minutes, shortened by tests only. */
  pairingWindowMs?: number;
}

/**
 * One matter.js ServerNode with an Aggregator and one bridged endpoint per exposed equipment.
 *
 * Pairing is closed unless the owner opened it. matter.js opens commissioning by itself on an
 * uncommissioned node, which `commissioning.enabled: false` turns off; the window is then opened
 * and closed only through the node's DeviceCommissioner: while no window is open nothing
 * commissionable is announced and the PASE responder is gone, so even the right code is refused.
 * That works on a live node, and an already paired controller is not affected.
 *
 * Everything that touches the node runs one after the other on a queue.
 */
export class Bridge extends EventEmitter {
  private node: ServerNode | undefined;
  private aggregator: Endpoint | undefined;
  private readonly entries = new Map<string, Entry>();
  private queue: Promise<unknown> = Promise.resolve();
  private latest: Desired[] = [];
  private qr: string | undefined;
  private until: number | undefined;
  private timer: NodeJS.Timeout | undefined;
  error: string | undefined;

  constructor(private readonly opts: BridgeOptions) {
    super();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  get running(): boolean {
    return this.node !== undefined;
  }

  get paired(): boolean {
    return this.node?.lifecycle.isCommissioned ?? false;
  }

  /** The codes are only given while the window is open. */
  get pairing(): PairingView {
    const codes = this.node?.state.commissioning.pairingCodes;
    if (this.until === undefined || !codes || this.qr === undefined) return { open: false };
    return { open: true, until: this.until, manualCode: codes.manualPairingCode, qrSvg: this.qr };
  }

  /** Create the node, with the current endpoints, and bring it online. Pairing stays closed. */
  start(): Promise<void> {
    return this.serial(() => this.startNode());
  }

  private async startNode(): Promise<void> {
    if (this.node) return;
    const { port, storageDir, log } = this.opts;
    try {
      setupMatterJs(log, storageDir);
      const { AggregatorEndpoint } = await import("@matter/main/endpoints/aggregator");
      const codes = loadOrCreateCodes(storageDir);
      const node = await matter.ServerNode.create(quietRootEndpoint(), {
        id: "sowel",
        network: { port },
        commissioning: { passcode: codes.passcode, discriminator: codes.discriminator, enabled: false },
        productDescription: { name: "Sowel bridge", deviceType: AggregatorEndpoint.deviceType },
        basicInformation: {
          vendorName: "Sowel",
          vendorId: matter.VendorId(0xfff1),
          nodeLabel: "Sowel bridge",
          productName: "Matter bridge",
          productId: 0x8000,
          serialNumber: "sowel-matter",
          uniqueId: "sowel-matter-bridge",
          hardwareVersion: 1,
          hardwareVersionString: "1",
          softwareVersion: 1,
          softwareVersionString: "0.1.0",
        },
      });
      this.node = node;
      const aggregator = new matter.Endpoint(AggregatorEndpoint, { id: "aggregator" });
      await node.add(aggregator);
      this.aggregator = aggregator;
      const changed = () => void this.emit("change");
      node.lifecycle.commissioned.on(changed);
      node.lifecycle.decommissioned.on(changed);
      for (const d of this.latest) await this.add(d);
      await node.start();
      this.error = undefined;
      log.info("Matter bridge started", { port, exposed: this.entries.size, paired: node.lifecycle.isCommissioned });
    } catch (err) {
      this.error = `The Matter bridge could not start on port ${port}: ${errMessage(err)}`;
      log.error(this.error);
      await this.closeNode();
    }
    this.emit("change");
  }

  private async closeNode(): Promise<void> {
    this.clearWindow();
    const node = this.node;
    this.node = undefined;
    this.aggregator = undefined;
    this.entries.clear();
    try {
      await node?.close();
    } catch (err) {
      this.opts.log.warn("Error while closing the Matter node", { reason: errMessage(err) });
    }
  }

  async stop(): Promise<void> {
    await this.serial(() => this.closeNode());
  }

  // ---- endpoints ------------------------------------------------------------

  /** Bring the bridge in line with `desired`. Idempotent; only the latest call matters. */
  apply(desired: Desired[]): Promise<void> {
    this.latest = desired;
    return this.serial(() => this.sync());
  }

  private async sync(): Promise<void> {
    if (!this.node) return;
    const wanted = new Map(this.latest.map((d) => [d.id, d]));
    for (const [id, entry] of [...this.entries]) {
      const d = wanted.get(id);
      if (!d || d.kind !== entry.kind || d.positionAware !== entry.positionAware) await this.remove(id);
    }
    for (const d of wanted.values()) {
      const entry = this.entries.get(d.id);
      if (!entry) {
        await this.add(d);
        continue;
      }
      try {
        await entry.bridged.setLabel(d.label);
        await entry.bridged.setReachable(d.reachable);
        await entry.bridged.mirror(d.state);
      } catch (err) {
        this.opts.log.warn("Could not update an endpoint", { id: d.id, reason: errMessage(err) });
      }
    }
  }

  private async add(d: Desired): Promise<void> {
    if (!this.aggregator) return;
    try {
      const bridged = createBridgedEndpoint({ ...d, orders: this.opts.orders, log: this.opts.log });
      await this.aggregator.add(bridged.endpoint);
      this.entries.set(d.id, { bridged, kind: d.kind, positionAware: d.positionAware });
    } catch (err) {
      this.opts.log.warn("Could not add an endpoint", { id: d.id, reason: errMessage(err) });
    }
  }

  private async remove(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    try {
      await entry.bridged.endpoint.close();
    } catch (err) {
      this.opts.log.warn("Could not close an endpoint", { id, reason: errMessage(err) });
    }
  }

  /** The endpoint number matter.js gave an equipment (kept across restarts). */
  endpointNumber(id: string): number | undefined {
    const entry = this.entries.get(id);
    return entry ? Number(entry.bridged.endpoint.number) : undefined;
  }

  // ---- pairing ----------------------------------------------------------------

  /** Open the pairing window for 10 minutes (again from now when already open). */
  openPairing(): Promise<void> {
    return this.serial(async () => {
      const node = this.node;
      if (!node) throw new Error("The Matter bridge is not running");
      this.qr = await qrSvg(node.state.commissioning.pairingCodes.qrPairingCode);
      const windowMs = this.opts.pairingWindowMs ?? PAIRING_WINDOW_MS;
      await this.commissioner(node).allowBasicCommissioning({
        timeout: matter.Millis(windowMs),
        onClose: () => this.windowClosed(),
      });
      this.until = Date.now() + windowMs;
      // matter.js ends the window by itself on success and on expiry; this only keeps our view in step if it is late.
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.windowClosed(), windowMs + 1000);
      this.timer.unref();
      this.emit("change");
    });
  }

  private commissioner(node: ServerNode) {
    return node.env.get(protocol.DeviceCommissioner);
  }

  closePairing(): Promise<void> {
    return this.serial(async () => {
      if (this.node) await this.commissioner(this.node).endCommissioning();
      this.windowClosed();
    });
  }

  private windowClosed(): void {
    if (this.until === undefined) return;
    this.clearWindow();
    this.emit("change");
  }

  private clearWindow(): void {
    this.until = undefined;
    this.qr = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * Factory reset: the node goes offline first (`erase()` brings an online node back online, which
   * would announce the old code), forgets its fabrics and endpoint numbers, new codes are drawn and
   * the node restarts with pairing closed. Exposure settings live elsewhere and are kept.
   */
  reset(): Promise<void> {
    return this.serial(async () => {
      const node = this.node;
      if (node) {
        await node.stop();
        await node.erase();
      }
      await this.closeNode();
      rmSync(resolve(this.opts.storageDir, "sowel"), { recursive: true, force: true });
      writeNewCodes(this.opts.storageDir);
      this.opts.log.info("Matter pairing reset: new passcode and discriminator");
      await this.startNode();
    });
  }
}
