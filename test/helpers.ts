import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Aedes } from "aedes";
import mqtt, { type MqttClient } from "mqtt";
import { Bridge } from "../src/bridge.js";
import { ConfigStore } from "../src/config.js";
import { Link } from "../src/link.js";
import { createLogger } from "../src/log.js";
import { Service } from "../src/service.js";

export async function until(check: () => boolean | Promise<boolean>, ms = 8000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function freeUdpPort(): Promise<number> {
  const s = createSocket("udp4");
  await new Promise<void>((r) => s.bind(0, "127.0.0.1", r));
  const port = s.address().port;
  s.close();
  return port;
}

/** A real MQTT broker in this process, on 127.0.0.1; it can be cut and brought back on the same port. */
export class TestBroker {
  aedes!: Aedes;
  private server!: Server;
  private sockets = new Set<Socket>();
  port = 0;

  async start(): Promise<this> {
    this.aedes = await Aedes.createBroker();
    await this.listen(0);
    return this;
  }

  private listen(port: number): Promise<void> {
    this.server = createServer((s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
      this.aedes.handle(s);
    });
    return new Promise((r) => this.server.listen(port, "127.0.0.1", () => {
      this.port = (this.server.address() as { port: number }).port;
      r();
    }));
  }

  get url(): string {
    return `mqtt://127.0.0.1:${this.port}`;
  }

  /** Cut every connection and stop accepting new ones. */
  async cut(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  restore(): Promise<void> {
    return this.listen(this.port);
  }

  async stop(): Promise<void> {
    await this.cut().catch(() => {});
    await new Promise<void>((r) => this.aedes.close(() => r()));
  }
}

export interface Order {
  id: string;
  payload: { tx: number; sentAt: number; command: string; position?: number };
  retained: boolean;
  qos: number;
}

/** Plays the recipe inside Sowel: publishes the list and states, takes the orders and answers them. */
export class FakeRecipe {
  readonly orders: Order[] = [];
  /** What to answer; `null` stays silent. */
  respond: (o: Order) => { success: boolean; error?: string } | null = () => ({ success: true });
  private client: MqttClient;

  private constructor(url: string) {
    this.client = mqtt.connect(url, {
      will: { topic: "sowel-matter/sowel/state", payload: Buffer.from("offline"), qos: 1, retain: true },
    });
    this.client.on("error", () => {});
    this.client.on("message", (topic, payload, packet) => {
      const m = /^sowel-matter\/([^/]+)\/set$/.exec(topic);
      if (!m) return;
      const order: Order = { id: m[1]!, payload: JSON.parse(payload.toString()), retained: packet.retain, qos: packet.qos };
      this.orders.push(order);
      const answer = this.respond(order);
      if (answer) {
        this.client.publish(`sowel-matter/${order.id}/response`, JSON.stringify({ tx: order.payload.tx, ...answer }));
      }
    });
  }

  static async connect(url: string): Promise<FakeRecipe> {
    const r = new FakeRecipe(url);
    await new Promise<void>((ok) => r.client.once("connect", () => ok()));
    await r.client.subscribeAsync("sowel-matter/+/set", { qos: 2 });
    return r;
  }

  private retained(topic: string, payload: unknown): Promise<unknown> {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    return this.client.publishAsync(topic, text, { qos: 1, retain: true });
  }

  get connected(): boolean {
    return this.client.connected;
  }

  online = () => this.retained("sowel-matter/sowel/state", "online");
  offline = () => this.retained("sowel-matter/sowel/state", "offline");
  equipments = (list: unknown) => this.retained("sowel-matter/equipments", list);
  state = (id: string, s: unknown) => this.retained(`sowel-matter/${id}`, s);
  raw = (topic: string, text: string) => this.client.publishAsync(topic, text, { qos: 1, retain: true });
  /** Publishes with the retain flag set a command that must never be honoured. */
  respondLate = (id: string, tx: number) =>
    this.client.publishAsync(`sowel-matter/${id}/response`, JSON.stringify({ tx, success: true }));

  async close(): Promise<void> {
    await this.client.endAsync(true);
  }
}

export interface Stack {
  dir: string;
  logs: string[];
  broker: TestBroker;
  recipe: FakeRecipe;
  link: Link;
  bridge: Bridge;
  config: ConfigStore;
  service: Service;
  matterPort: number;
  stop(): Promise<void>;
}

export const LIGHT = { id: "11111111-aaaa-bbbb-cccc-000000000001", name: "Lampe", zone: "Salon", kind: "light", position: false, openRefused: false };
export const SHUTTER = { id: "11111111-aaaa-bbbb-cccc-000000000002", name: "Volet", zone: "Salon", kind: "cover", position: true, openRefused: false };
export const GATE = { id: "11111111-aaaa-bbbb-cccc-000000000003", name: "Portail", zone: "Dehors", kind: "gate", position: false, openRefused: true };

/** Everything the service is, on a real broker and a real matter.js node (ephemeral ports, 127.0.0.1). */
export async function startStack(opts: { dir?: string; broker?: TestBroker; recipeOnline?: boolean; pairingWindowMs?: number } = {}): Promise<Stack> {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "sowel-matter-test-"));
  const broker = opts.broker ?? (await new TestBroker().start());
  const logs: string[] = [];
  const log = createLogger((l) => logs.push(l));
  const recipe = await FakeRecipe.connect(broker.url);
  if (opts.recipeOnline !== false) await recipe.online();
  const link = new Link({ url: broker.url, log });
  const matterPort = await freeUdpPort();
  const bridge = new Bridge({ port: matterPort, storageDir: join(dir, "matter"), orders: link, log, pairingWindowMs: opts.pairingWindowMs });
  const config = new ConfigStore(dir, log);
  const service = new Service(link, bridge, config, log);
  await bridge.start();
  await until(() => link.brokerUp, 8000, "the broker link");
  return {
    dir, logs, broker, recipe, link, bridge, config, service, matterPort,
    async stop() {
      await link.close().catch(() => {});
      await bridge.stop();
      await recipe.close();
      if (!opts.broker) await broker.stop();
    },
  };
}

export const rmDir = (dir: string) => rmSync(dir, { recursive: true, force: true });
