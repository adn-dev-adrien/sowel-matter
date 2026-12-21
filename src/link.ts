import { EventEmitter } from "node:events";
import mqtt, { type MqttClient } from "mqtt";
import { KINDS } from "./config.js";
import type { Kind } from "./endpoints.js";
import { errMessage, type Logger } from "./log.js";
import type { Command, OrderResult, Orders } from "./orders.js";

const BASE = "sowel-matter";
const SERVICE_STATE = `${BASE}/service/state`;
const RESPONSE_TIMEOUT_MS = 5000;
const WARN_EVERY_MS = 60_000;
/** Equipment ids are UUIDs in Sowel; this keeps them out of MQTT wildcards and clear of the fixed topics. */
const ID = /^[A-Za-z0-9-]{1,64}$/;

export interface Equipment {
  id: string;
  name: string;
  zone: string;
  kind: Kind;
  position: boolean;
  openRefused: boolean;
}

export interface EquipmentState {
  reachable: boolean;
  on: boolean | null;
  /** 0-100, 100 = open. */
  position: number | null;
  gate: "open" | "closed" | null;
}

export interface LinkOptions {
  url: string;
  username?: string;
  password?: string;
  log: Logger;
}

/** The MQTT side: what the recipe publishes, and the orders sent back. Emits `change` on any update. */
export class Link extends EventEmitter implements Orders {
  brokerUp = false;
  sowelOnline = false;
  /** null until the first `sowel-matter/equipments` message. */
  equipments: Map<string, Equipment> | null = null;
  readonly states = new Map<string, EquipmentState>();

  private readonly client: MqttClient;
  private readonly log: Logger;
  private readonly pending = new Map<string, (r: OrderResult) => void>();
  private tx = Date.now();
  private lastWarn = 0;
  private closing = false;

  constructor(opts: LinkOptions) {
    super();
    this.log = opts.log;
    this.client = mqtt.connect(opts.url, {
      username: opts.username,
      password: opts.password,
      queueQoSZero: false,
      will: { topic: SERVICE_STATE, payload: Buffer.from("offline"), qos: 1, retain: true },
    });
    this.client.on("connect", () => {
      this.brokerUp = true;
      this.client.subscribe([`${BASE}/sowel/state`, `${BASE}/equipments`, `${BASE}/+`, `${BASE}/+/response`], { qos: 1 });
      this.client.publish(SERVICE_STATE, "online", { qos: 1, retain: true });
      this.log.info("Connected to the broker");
      this.emit("change");
    });
    const down = (what: string) => (err?: Error) => {
      const wasUp = this.brokerUp;
      this.brokerUp = false;
      this.sowelOnline = false; // told again by the retained message once the broker is back
      this.failAll("The broker is not connected");
      if (wasUp) this.emit("change");
      if (!this.closing && Date.now() - this.lastWarn >= WARN_EVERY_MS) {
        this.lastWarn = Date.now();
        this.log.warn(`Broker ${what}`, err ? { reason: errMessage(err) } : undefined);
      }
    };
    this.client.on("close", down("connection closed"));
    this.client.on("error", down("error"));
    this.client.on("message", (topic, payload) => this.onMessage(topic, payload.toString("utf-8")));
  }

  private onMessage(topic: string, text: string): void {
    const parts = topic.split("/");
    if (parts[0] !== BASE) return;
    try {
      if (topic === `${BASE}/sowel/state`) this.sowelOnline = text === "online";
      else if (topic === `${BASE}/equipments`) this.onEquipments(text);
      else if (parts.length === 3 && parts[2] === "response") return this.onResponse(parts[1]!, text); // changes no state: no refresh
      else if (parts.length === 2 && ID.test(parts[1]!)) this.onState(parts[1]!, text);
      else return;
    } catch (err) {
      this.log.warn("Ignored an invalid message", { topic, reason: errMessage(err) });
      return;
    }
    this.emit("change");
  }

  private onEquipments(text: string): void {
    const list: unknown = JSON.parse(text);
    if (!Array.isArray(list)) throw new Error("not an array");
    const next = new Map<string, Equipment>();
    for (const raw of list) {
      const e = raw as Partial<Equipment> | null;
      const ok =
        e &&
        typeof e.id === "string" && ID.test(e.id) && e.id !== "equipments" &&
        typeof e.name === "string" && e.name.trim() !== "" && e.name.length <= 200 &&
        KINDS.includes(e.kind as Kind);
      if (!ok) {
        this.log.warn("Ignored an invalid equipment in the list");
        continue;
      }
      if (next.has(e.id!)) continue;
      next.set(e.id!, {
        id: e.id!,
        name: e.name!,
        zone: typeof e.zone === "string" ? e.zone.slice(0, 200) : "",
        kind: e.kind as Kind,
        position: e.position === true,
        openRefused: e.openRefused === true,
      });
    }
    this.equipments = next;
  }

  private onState(id: string, text: string): void {
    if (text === "") {
      this.states.delete(id); // a cleared retained message
      return;
    }
    const p = JSON.parse(text) as Record<string, unknown> | null;
    if (!p || typeof p.reachable !== "boolean") throw new Error("no reachable flag");
    const position = typeof p.position === "number" && p.position >= 0 && p.position <= 100 ? p.position : null;
    this.states.set(id, {
      reachable: p.reachable,
      on: typeof p.on === "boolean" ? p.on : null,
      position,
      gate: p.gate === "open" || p.gate === "closed" ? p.gate : null,
    });
  }

  private onResponse(id: string, text: string): void {
    const p = JSON.parse(text) as { tx?: unknown; success?: unknown; error?: unknown } | null;
    if (!p || (typeof p.tx !== "number" && typeof p.tx !== "string") || typeof p.success !== "boolean") {
      throw new Error("malformed response");
    }
    const key = `${id}:${String(p.tx)}`;
    const done = this.pending.get(key);
    if (!done) return; // late, unknown or already answered
    this.pending.delete(key);
    done(p.success ? { success: true } : { success: false, error: typeof p.error === "string" ? p.error : "The equipment refused the order" });
  }

  private failAll(error: string): void {
    for (const done of [...this.pending.values()]) done({ success: false, error });
    this.pending.clear();
  }

  /** Whether an order for this equipment may leave now. */
  unreachableReason(id: string): string | null {
    if (!this.client.connected) return "The broker is not connected";
    if (!this.sowelOnline) return "Sowel is offline";
    if (!this.states.get(id)?.reachable) return "The equipment is unreachable";
    return null;
  }

  send(id: string, command: Command, position?: number): Promise<OrderResult> {
    const refusal = this.unreachableReason(id);
    if (refusal) return Promise.resolve({ success: false, error: refusal });
    const tx = ++this.tx;
    const key = `${id}:${tx}`;
    return new Promise<OrderResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        resolve({ success: false, error: "No answer from Sowel" });
      }, RESPONSE_TIMEOUT_MS);
      this.pending.set(key, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      const payload = JSON.stringify({ tx, sentAt: Date.now(), command, ...(position !== undefined && { position }) });
      this.client.publish(`${BASE}/${id}/set`, payload, { qos: 0, retain: false }, (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(key);
        resolve({ success: false, error: "The order could not be sent" });
      });
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.failAll("Shutting down");
    if (this.client.connected) {
      // The will only fires on an unclean exit: say it ourselves.
      await this.client.publishAsync(SERVICE_STATE, "offline", { qos: 1, retain: true }).catch(() => {});
    }
    await this.client.endAsync();
  }
}
