import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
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

export const TOKEN = "swa_test-token";

/** What a test says about one equipment, in the terms the service cares about. */
export interface SimpleEquipment {
  id: string;
  name: string;
  zone: string;
  kind: string;
  position?: boolean;
  openRefused?: boolean;
}
export interface SimpleState {
  reachable?: boolean;
  on?: boolean | null;
  position?: number | null;
  gate?: string | null;
}
export interface Intent {
  id: string;
  intent: string;
  value?: unknown;
  /** The keys of the request body: nothing but `intent` and `value` may ever be there. */
  keys: string[];
  auth: string | undefined;
}

const TYPE: Record<string, string> = { light: "light_onoff", plug: "switch", cover: "shutter", gate: "gate" };
const INTENTS: Record<string, string[]> = {
  light: ["turn_on", "turn_off", "toggle"],
  plug: ["turn_on", "turn_off", "toggle"],
  cover: ["open", "close", "stop"],
  gate: ["open", "close"],
};

/** Sowel's API in this process, on 127.0.0.1: the lists, `/ws` events and the intent route. It can be cut and brought back on the same port. */
export class FakeSowel {
  readonly intents: Intent[] = [];
  /** What to answer; `null` stays silent. */
  respond: (i: Intent) => { status?: number; body: unknown } | null = () => ({ body: { result: "sent", orders: [] } });
  /** The token the API accepts. */
  token = TOKEN;
  list: SimpleEquipment[] = [];
  private states = new Map<string, SimpleState>();
  private server!: ReturnType<typeof createHttp>;
  private wss = new WebSocketServer({ noServer: true });
  private sockets = new Set<Socket>();
  /** Sockets that sent `subscribe`. */
  readonly subscribed = new Set<WebSocket>();
  port = 0;
  /** While set, the equipment list is answered (from a snapshot taken at the request) only once it resolves. */
  holdList: Promise<void> | null = null;
  /** Equipment list requests received. */
  listRequests = 0;
  /** Do not answer `{"type":"ping"}`. */
  mute = false;
  /** `Authorization` headers seen on the socket handshake. */
  readonly handshakes: (string | undefined)[] = [];

  async start(): Promise<this> {
    await this.listen(0);
    return this;
  }

  private listen(port: number): Promise<void> {
    this.server = createHttp((req, res) => this.http(req, res));
    this.server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    this.server.on("upgrade", (req, socket, head) => {
      this.handshakes.push(req.headers.authorization);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        if (req.headers.authorization !== `Bearer ${this.token}`) return ws.close(4001, "Invalid token");
        ws.on("message", (d) => {
          const m = JSON.parse(d.toString()) as { type?: string; topics?: string[] };
          if (m.type === "ping" && !this.mute) ws.send(JSON.stringify({ type: "pong" }));
          if (m.type === "subscribe" && m.topics?.includes("equipments")) this.subscribed.add(ws);
        });
        ws.on("close", () => this.subscribed.delete(ws));
        ws.send(JSON.stringify({ type: "connected" }));
      });
    });
    return new Promise((r) =>
      this.server.listen(port, "127.0.0.1", () => {
        this.port = (this.server.address() as { port: number }).port;
        r();
      }),
    );
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private equipment(e: SimpleEquipment) {
    const st = this.states.get(e.id) ?? {};
    const intents = INTENTS[e.kind]!.filter((i) => !(e.openRefused && i === "open")).map((intent) => ({ intent }));
    if (e.kind === "cover" && e.position) intents.push({ intent: "set_position", min: 0, max: 100, step: 1, unit: "%" } as never);
    const bindings = [
      e.kind === "light" || e.kind === "plug" ? { alias: "state", category: "light_state", value: st.on ?? null } : null,
      e.kind === "cover" ? { alias: "position", category: "shutter_position", value: st.position ?? null } : null,
      e.kind === "gate" ? { alias: "gate_state", category: "gate_state", value: st.gate ?? null } : null,
    ].filter(Boolean);
    return {
      id: e.id, name: e.name, zoneId: `z-${e.zone}`, type: TYPE[e.kind], enabled: true,
      status: st.reachable === false ? "offline" : "online",
      intents: this.noIntents.has(e.id) ? [] : intents,
      dataBindings: bindings,
    };
  }
  private noIntents = new Set<string>();

  private http(req: IncomingMessage, res: ServerResponse): void {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${this.token}`) return json(401, { error: "Unauthorized" });
    const path = req.url ?? "";
    if (req.method === "GET" && path === "/api/v1/equipments") {
      this.listRequests++;
      const snapshot = this.list.map((e) => this.equipment(e));
      void (this.holdList ?? Promise.resolve()).then(() => json(200, snapshot));
      return;
    }
    if (req.method === "GET" && path === "/api/v1/zones") {
      return json(200, [{ id: "z-root", name: "Maison", children: [...new Set(this.list.map((e) => e.zone))].map((z) => ({ id: `z-${z}`, name: z, children: [] })) }]);
    }
    const m = /^\/api\/v1\/equipments\/([^/]+)\/intent$/.exec(path);
    if (req.method === "POST" && m) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const b = JSON.parse(body) as { intent: string; value?: unknown };
        const i: Intent = { id: m[1]!, intent: b.intent, ...("value" in b && { value: b.value }), keys: Object.keys(b), auth: req.headers.authorization };
        this.intents.push(i);
        const answer = this.respond(i);
        if (answer) json(answer.status ?? 200, answer.body);
      });
      return;
    }
    json(404, { error: "not found" });
  }

  private emit(events: unknown[]): void {
    for (const ws of this.subscribed) ws.send(JSON.stringify(events));
  }

  /** Replace the list and tell the subscribers. */
  equipments(list: SimpleEquipment[]): void {
    this.list = list;
    this.emit([{ type: "equipment.updated", equipment: { id: list[0]?.id ?? "none" } }]);
  }
  /** Sowel drops an equipment and says so. */
  remove(id: string): void {
    this.list = this.list.filter((e) => e.id !== id);
    this.emit([{ type: "equipment.removed", equipmentId: id }]);
  }
  /** Sets the state of an equipment and tells the subscribers what changed. */
  state(id: string, s: SimpleState): void {
    const e = this.list.find((x) => x.id === id);
    const before = this.states.get(id) ?? {};
    this.states.set(id, s);
    if (!e) return;
    const events: unknown[] = [];
    const alias = e.kind === "cover" ? "position" : e.kind === "gate" ? "gate_state" : "state";
    const value = e.kind === "cover" ? s.position ?? null : e.kind === "gate" ? s.gate ?? null : s.on ?? null;
    events.push({ type: "equipment.data.changed", equipmentId: id, alias, value, previous: null });
    if ((before.reachable !== false) !== (s.reachable !== false)) {
      events.push({ type: "equipment.status.changed", equipmentId: id, equipmentName: e.name, oldStatus: "online", newStatus: s.reachable === false ? "offline" : "online" });
    }
    this.emit(events);
  }
  /** Sowel stops listing intents for this equipment (disabled, confirmation, ...). */
  setCapable(id: string, capable: boolean): void {
    if (capable) this.noIntents.delete(id);
    else this.noIntents.add(id);
    this.emit([{ type: "equipment.updated", equipment: { id } }]);
  }

  /** Cut every connection and stop accepting new ones. */
  async cut(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate();
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
  restore(): Promise<void> {
    return this.listen(this.port);
  }
  async stop(): Promise<void> {
    await this.cut().catch(() => {});
    this.wss.close();
  }
}

export interface Stack {
  dir: string;
  logs: string[];
  sowel: FakeSowel;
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

/** Everything the service is, on a fake Sowel and a real matter.js node (ephemeral ports, 127.0.0.1). */
export async function startStack(opts: { dir?: string; sowel?: FakeSowel; sowelDown?: boolean; token?: string; pairingWindowMs?: number } = {}): Promise<Stack> {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "sowel-matter-test-"));
  const logs: string[] = [];
  const log = createLogger((l) => logs.push(l));
  const sowel = opts.sowel ?? (await new FakeSowel().start());
  if (opts.sowelDown) await sowel.cut();
  const link = new Link({ url: sowel.url, token: opts.token ?? TOKEN, log });
  // freeUdpPort releases the port before the bridge binds it: another process can take it in between
  // (the Bridge then logs "could not start" and a later openPairing says "not running"). Pick again.
  let matterPort = 0;
  let bridge!: Bridge;
  let config!: ConfigStore;
  let service!: Service;
  for (let attempt = 1; ; attempt++) {
    matterPort = await freeUdpPort();
    bridge = new Bridge({ port: matterPort, storageDir: join(dir, "matter"), orders: link, log, pairingWindowMs: opts.pairingWindowMs });
    config = new ConfigStore(dir, log);
    service = new Service(link, bridge, config, log); // before start: the saved endpoints are queued ahead of it
    await bridge.start();
    if (bridge.running) break;
    if (attempt === 5) throw new Error(bridge.error ?? "The Matter bridge did not start");
  }
  if (!opts.sowelDown) await until(() => link.online, 8000, "the Sowel link");
  return {
    dir, logs, sowel, link, bridge, config, service, matterPort,
    async stop() {
      await link.close().catch(() => {});
      await bridge.stop();
      if (!opts.sowel) await sowel.stop();
    },
  };
}

export const rmDir = (dir: string) => rmSync(dir, { recursive: true, force: true });
