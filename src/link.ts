import { EventEmitter } from "node:events";
import WebSocket from "ws";
import type { Kind } from "./endpoints.js";
import { errMessage, type Logger } from "./log.js";
import type { Command, OrderResult, Orders } from "./orders.js";

const REQUEST_TIMEOUT_MS = 5000;
const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 30_000;
const WARN_EVERY_MS = 60_000;
const PING_EVERY_MS = 30_000;
const PONG_WITHIN_MS = 10_000;

/** Sowel's equipment type -> the Matter device it becomes. Anything else is not offered. */
const KIND_OF_TYPE: Record<string, Kind> = {
  light_onoff: "light",
  light_dimmable: "light",
  light_color: "light",
  switch: "plug",
  shutter: "cover",
  awning: "cover",
  gate: "gate",
};

/** The intents a kind needs: Sowel lists what it accepts now, the service copies none of its rules. */
function needs(kind: Kind, intents: Set<string>): boolean {
  if (kind === "light" || kind === "plug") return intents.has("turn_on") && intents.has("turn_off");
  if (kind === "cover") return intents.has("open") && intents.has("close");
  return intents.has("open") || intents.has("close");
}

export interface Equipment {
  id: string;
  name: string;
  zone: string;
  kind: Kind;
  position: boolean;
  /** A gate Sowel will not open now (confirmation required): closing may still work. */
  openRefused: boolean;
  /** Sowel's intents cover what the kind needs right now. Not capable: known, never reachable. */
  capable: boolean;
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
  token: string;
  log: Logger;
  /** Keepalive on the socket: ping every `pingMs`, drop it when nothing comes back within `pongMs`. */
  pingMs?: number;
  pongMs?: number;
}

interface Binding {
  alias: string;
  category?: string;
  value?: unknown;
}
interface Raw {
  id: string;
  name: string;
  zoneId: string;
  type: string;
  status: string;
  intents: Set<string>;
  bindings: Binding[];
}

const INTENT_OF: Record<Command, string> = {
  on: "turn_on",
  off: "turn_off",
  toggle: "toggle",
  open: "open",
  close: "close",
  stop: "stop",
  position: "set_position",
};
const isOn = (v: unknown) => v === true || v === 1 || (typeof v === "string" && v.toUpperCase() === "ON");

/** Sowel's API: the equipments and their intents over HTTP, the changes over `/ws`. Emits `change` on any update. */
export class Link extends EventEmitter implements Orders {
  /** The list is loaded and the socket is open. */
  online = false;
  /** Sowel answered 401 or 403: the token is wrong, revoked or too narrow. */
  refused = false;
  /** null until the first load. */
  equipments: Map<string, Equipment> | null = null;
  readonly states = new Map<string, EquipmentState>();

  private readonly base: string;
  private readonly token: string;
  private readonly log: Logger;
  private readonly pingMs: number;
  private readonly pongMs: number;
  private readonly raw = new Map<string, Raw>();
  private zones = new Map<string, string>();
  private socket: WebSocket | undefined;
  private retry = FIRST_RETRY_MS;
  private timer: NodeJS.Timeout | undefined;
  private lastWarn = 0;
  private closing = false;
  private loading: Promise<void> | undefined;
  private dirty = false;

  constructor(opts: LinkOptions) {
    super();
    this.log = opts.log;
    this.token = opts.token;
    this.pingMs = opts.pingMs ?? PING_EVERY_MS;
    this.pongMs = opts.pongMs ?? PONG_WITHIN_MS;
    this.base = opts.url.replace(/\/+$/, "");
    this.connect();
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.token}` };
  }

  private connect(): void {
    if (this.closing) return;
    const ws = new WebSocket(`${this.base.replace(/^http/, "ws")}/ws`, { headers: this.headers(), handshakeTimeout: REQUEST_TIMEOUT_MS });
    this.socket = ws;
    ws.on("open", () => {
      this.keepalive(ws);
      ws.send(JSON.stringify({ type: "subscribe", topics: ["equipments"] }));
      // The socket first, then the list: nothing that changes in between is missed.
      this.load().then(
        () => {
          if (this.socket !== ws || ws.readyState !== WebSocket.OPEN) return;
          this.retry = FIRST_RETRY_MS;
          this.refused = false;
          this.online = true;
          this.log.info("Connected to Sowel");
          this.emit("change");
        },
        (err: unknown) => {
          this.noteFailure(err);
          ws.terminate();
        },
      );
    });
    ws.on("message", (data) => this.onMessage(data.toString()));
    ws.on("unexpected-response", (_req, res) => {
      if (res.statusCode === 401 || res.statusCode === 403) this.refused = true;
      this.noteFailure(new Error(`HTTP ${res.statusCode}`));
      res.resume();
      ws.terminate(); // with this listener, ws leaves the half-open request to us
    });
    ws.on("error", (err) => this.noteFailure(err));
    ws.on("close", (code) => {
      if (code === 4001) this.refused = true; // Sowel closes a refused token after the handshake
      this.down(ws);
    });
  }

  /** Sowel answers `{"type":"ping"}` with a pong; a socket that stays silent after one is dead, not just quiet. */
  private keepalive(ws: WebSocket): void {
    let waiting: NodeJS.Timeout | undefined;
    const every = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN || waiting) return;
      ws.send(JSON.stringify({ type: "ping" }));
      waiting = setTimeout(() => ws.terminate(), this.pongMs);
      waiting.unref();
    }, this.pingMs);
    every.unref();
    ws.on("message", () => {
      clearTimeout(waiting);
      waiting = undefined;
    });
    ws.on("close", () => {
      clearInterval(every);
      clearTimeout(waiting);
    });
  }

  private noteFailure(err: unknown): void {
    if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
      this.refused = true;
      this.socket?.terminate(); // a revoked token ends the session: reconnect, and say so
    }
    if (this.closing || Date.now() - this.lastWarn < WARN_EVERY_MS) return;
    this.lastWarn = Date.now();
    this.log.warn(this.refused ? "Sowel refused the token" : "Sowel is not reachable", { reason: errMessage(err) });
  }

  private down(ws: WebSocket): void {
    if (this.socket !== ws) return;
    const was = this.online;
    this.online = false;
    this.failPending();
    this.socket = undefined;
    // A refused token will not get better in a second: wait longer.
    const wait = this.refused ? 10_000 : this.retry;
    this.retry = Math.min(this.retry * 2, MAX_RETRY_MS);
    if (!this.closing) this.timer = setTimeout(() => this.connect(), wait);
    if (was || this.refused) this.emit("change");
  }

  private async get(path: string): Promise<unknown> {
    const res = await fetch(`${this.base}${path}`, { headers: this.headers(), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new HttpError(res.status);
    return res.json();
  }

  /** Equipments and zones, from scratch. A call while one runs makes it read once more, so no event is lost. */
  private load(): Promise<void> {
    if (this.loading) {
      this.dirty = true;
      return this.loading;
    }
    this.loading = (async () => {
      try {
        do {
          this.dirty = false;
          await this.fetchAll();
        } while (this.dirty);
      } finally {
        this.loading = undefined;
      }
    })();
    return this.loading;
  }

  private async fetchAll(): Promise<void> {
    const [list, zones] = await Promise.all([this.get("/api/v1/equipments"), this.get("/api/v1/zones")]);
    if (!Array.isArray(list)) throw new Error("the equipment list is not an array");
    this.zones = new Map();
    const walk = (nodes: unknown): void => {
      if (!Array.isArray(nodes)) return;
      for (const z of nodes as { id?: unknown; name?: unknown; children?: unknown }[]) {
        if (typeof z?.id === "string" && typeof z.name === "string") this.zones.set(z.id, z.name);
        walk(z?.children);
      }
    };
    walk(zones);
    this.raw.clear();
    for (const e of list) {
      const r = parseRaw(e);
      if (r) this.raw.set(r.id, r);
    }
    this.rebuild();
  }

  /** Re-read after a structural event. */
  private reload(): void {
    this.load()
      .then(() => this.emit("change"))
      .catch((err: unknown) => this.noteFailure(err));
  }

  private onMessage(text: string): void {
    let events: unknown;
    try {
      events = JSON.parse(text);
    } catch {
      return;
    }
    let changed = false;
    for (const ev of Array.isArray(events) ? events : []) {
      const e = ev as { type?: unknown; equipmentId?: unknown; alias?: unknown; value?: unknown; newStatus?: unknown };
      if (typeof e?.type !== "string") continue;
      if (e.type === "equipment.created" || e.type === "equipment.updated") this.reload();
      else if (typeof e.equipmentId !== "string") continue;
      else if (e.type === "equipment.removed") {
        changed = this.raw.delete(e.equipmentId) || changed;
        this.build(e.equipmentId);
        if (this.loading) this.dirty = true; // the list being read may still hold it
      } else if (this.loading) {
        this.dirty = true; // the list being read may predate this event
      } else if (e.type === "equipment.data.changed") {
        const r = this.raw.get(e.equipmentId);
        const b = r?.bindings.find((x) => x.alias === e.alias);
        if (!r || !b) continue;
        b.value = e.value;
        changed = this.build(r.id) || changed;
      } else if (e.type === "equipment.status.changed") {
        const r = this.raw.get(e.equipmentId);
        if (!r || typeof e.newStatus !== "string") continue;
        r.status = e.newStatus;
        changed = this.build(r.id) || changed;
      }
    }
    if (changed) this.emit("change");
  }

  private rebuild(): void {
    this.equipments = new Map();
    this.states.clear();
    for (const id of this.raw.keys()) this.build(id);
  }

  /** Recompute one equipment from what Sowel said; true when it is a Matter candidate. */
  private build(id: string): boolean {
    const r = this.raw.get(id);
    const kind = r && KIND_OF_TYPE[r.type];
    if (!this.equipments) return false;
    if (!r || !kind) {
      this.equipments.delete(id);
      return this.states.delete(id);
    }
    const capable = needs(kind, r.intents);
    this.equipments.set(id, {
      id,
      name: r.name,
      zone: this.zones.get(r.zoneId) ?? "",
      kind,
      position: kind === "cover" && r.intents.has("set_position"),
      openRefused: kind === "gate" && !r.intents.has("open"),
      capable,
    });
    const value = (...cats: string[]) => r.bindings.find((b) => b.category !== undefined && cats.includes(b.category))?.value;
    const pos = value("shutter_position");
    const gate = value("gate_state");
    // Like Sowel's toggle: a light with several channels is on when any channel is.
    const lights = r.bindings.filter((b) => b.category === "light_state");
    const readings = lights.length ? lights : r.bindings.filter((b) => b.alias === "state");
    this.states.set(id, {
      reachable: capable && r.status !== "offline",
      on: readings.every((b) => b.value == null) ? null : readings.some((b) => isOn(b.value)),
      position: typeof pos === "number" && pos >= 0 && pos <= 100 ? pos : null,
      gate: gate === "open" || gate === "closed" ? gate : null,
    });
    return true;
  }

  private failPending(): void {
    for (const abort of [...this.inflight]) abort();
    this.inflight.clear();
  }
  private readonly inflight = new Set<() => void>();

  /** Why an order cannot leave now, or null. */
  unreachableReason(id: string): string | null {
    if (this.refused) return "Sowel refused the token";
    if (!this.online) return "Sowel is offline";
    if (!this.states.get(id)?.reachable) return "The equipment is unreachable";
    return null;
  }

  async send(id: string, command: Command, position?: number): Promise<OrderResult> {
    const refusal = this.unreachableReason(id);
    if (refusal) return { success: false, error: refusal };
    const body = { intent: INTENT_OF[command], ...(command === "position" && { value: position }) };
    const abort = new AbortController();
    const cancel = () => abort.abort();
    this.inflight.add(cancel);
    try {
      const res = await fetch(`${this.base}/api/v1/equipments/${encodeURIComponent(id)}/intent`, {
        method: "POST",
        headers: { ...this.headers(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      if (res.status === 401) {
        this.refused = true;
        this.emit("change");
        this.socket?.terminate(); // the reconnect re-checks the token and clears this when it is good again
        return { success: false, error: "Sowel refused the token" };
      }
      if (res.status === 403) {
        // Only a token too narrow for the route is the token's fault; any other 403 is this command's.
        const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
        if (body?.code !== "token_scope") return { success: false, error: "Sowel refused this order" };
        this.refused = true;
        this.emit("change");
        return { success: false, error: "Sowel refused the token" };
      }
      if (!res.ok) return { success: false, error: `Sowel answered ${res.status}` };
      const out = (await res.json()) as { result?: unknown; reason?: unknown };
      if (out.result === "sent" || out.result === "noop") return { success: true };
      const reason = typeof out.reason === "string" ? out.reason : "unknown";
      this.log.info("Sowel did not act", { id, command, result: String(out.result), reason });
      return { success: false, error: out.result === "refused" ? `Sowel refused: ${reason}` : `The order failed: ${reason}` };
    } catch (err) {
      const timeout = err instanceof Error && err.name === "TimeoutError";
      return { success: false, error: timeout ? "No answer from Sowel" : "The order could not be sent" };
    } finally {
      this.inflight.delete(cancel);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.timer);
    this.failPending();
    this.socket?.terminate();
  }
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

function parseRaw(e: unknown): Raw | null {
  const x = e as Record<string, unknown> | null;
  if (!x || typeof x.id !== "string" || typeof x.name !== "string" || typeof x.type !== "string") return null;
  const intents = new Set<string>();
  for (const c of Array.isArray(x.intents) ? x.intents : []) {
    if (typeof (c as { intent?: unknown })?.intent === "string") intents.add((c as { intent: string }).intent);
  }
  const bindings = (Array.isArray(x.dataBindings) ? x.dataBindings : []).flatMap((b: unknown): Binding[] => {
    const d = b as Record<string, unknown> | null;
    return d && typeof d.alias === "string"
      ? [{ alias: d.alias, category: typeof d.category === "string" ? d.category : undefined, value: d.value }]
      : [];
  });
  return {
    id: x.id,
    name: x.name,
    zoneId: typeof x.zoneId === "string" ? x.zoneId : "",
    type: x.type,
    status: typeof x.status === "string" ? x.status : "online",
    intents,
    bindings,
  };
}
