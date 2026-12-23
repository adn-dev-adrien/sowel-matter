import type { Bridge, Desired, PairingView } from "./bridge.js";
import type { ConfigStore, Entry } from "./config.js";
import type { MirroredState } from "./endpoints.js";
import { sowelToMatterPosition } from "./covering-server.js";
import type { Equipment, Link } from "./link.js";
import { errMessage, type Logger } from "./log.js";
import { collisionKey, effectiveName, MAX_NAME_BYTES, utf8Length } from "./names.js";

export class ServiceError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413,
    readonly code: "unknown_equipment" | "name_too_long" | "name_taken" | "invalid" | "too_large",
    message: string,
    readonly extra: object = {},
  ) {
    super(message);
  }
}

export interface EquipmentView {
  id: string;
  name: string;
  zone: string;
  kind: Equipment["kind"];
  openRefused: boolean;
  exposed: boolean;
  voiceName: string | null;
  effectiveName: string;
  reachable: boolean;
  /** Another exposed equipment answers to the same name (a rename in Sowel can cause it): both keep working. */
  conflictWith?: { name: string; zone: string };
}

export interface StateView {
  /** Sowel answers and the list is loaded. */
  sowel: boolean;
  /** Sowel refused the token. */
  refused: boolean;
  /** The equipment list has been loaded at least once. */
  listed: boolean;
  paired: boolean;
  error?: string;
  pairing: PairingView & { secondsLeft?: number };
  equipments: EquipmentView[];
}

/** The exposure settings, Sowel's list and the Matter bridge, kept in line. */
export class Service {
  constructor(
    private readonly link: Link,
    private readonly bridge: Bridge,
    private readonly config: ConfigStore,
    private readonly log: Logger,
  ) {
    // The saved description stands in for Sowel's list until it is loaded, so that the bridge
    // comes back with its endpoints and Alexa never sees them vanish at a restart.
    this.push();
    link.on("change", () => {
      this.remember();
      this.push();
    });
  }

  private push(): void {
    this.bridge.apply(this.desired()).catch(() => {});
  }

  private catalog(): Map<string, Equipment> {
    if (this.link.equipments) return this.link.equipments;
    return new Map(
      [...this.config.entries].map(([id, e]) => [
        id,
        { id, name: e.name, zone: e.zone, kind: e.kind, position: e.position, openRefused: false, capable: true },
      ]),
    );
  }

  /** Keep the saved description of exposed equipments current. */
  private remember(): void {
    const list = this.link.equipments;
    if (!list) return;
    let dirty = false;
    for (const [id, entry] of this.config.entries) {
      const e = list.get(id);
      if (!e || (entry.name === e.name && entry.zone === e.zone && entry.kind === e.kind && entry.position === e.position)) continue;
      Object.assign(entry, { name: e.name, zone: e.zone, kind: e.kind, position: e.position });
      dirty = true;
    }
    if (!dirty) return;
    try {
      this.config.save();
    } catch (err) {
      // A full disk must not stop the bridge: this copy only serves the next start.
      this.log.warn("Could not save config.json", { reason: errMessage(err) });
    }
  }

  private nameOf(e: Equipment): string {
    return effectiveName(e.name, this.config.entries.get(e.id)?.voiceName ?? null);
  }

  private reachable(id: string): boolean {
    return this.link.online && this.link.states.get(id)?.reachable === true;
  }

  desired(): Desired[] {
    const out: Desired[] = [];
    for (const e of this.catalog().values()) {
      if (!this.config.entries.get(e.id)?.exposed) continue;
      const st = this.link.states.get(e.id);
      let state: MirroredState;
      if (e.kind === "light" || e.kind === "plug") state = { kind: "onoff", on: st?.on ?? false };
      else if (e.kind === "gate") {
        state = { kind: "lift", percent100ths: st?.gate === "open" ? 0 : st?.gate === "closed" ? 10000 : null };
      } else {
        state = { kind: "lift", percent100ths: st?.position == null ? null : sowelToMatterPosition(st.position) };
      }
      out.push({
        id: e.id,
        kind: e.kind,
        positionAware: e.kind === "gate" || e.position,
        label: this.nameOf(e),
        reachable: this.reachable(e.id),
        state,
      });
    }
    return out;
  }

  view(): StateView {
    // An equipment Sowel does not offer an intent for now stays listed only if the owner chose it.
    const catalog = [...this.catalog().values()].filter((e) => e.capable || this.config.entries.has(e.id));
    const byName = new Map<string, Equipment[]>();
    for (const e of catalog) {
      if (!this.config.entries.get(e.id)?.exposed) continue;
      const key = collisionKey(this.nameOf(e));
      byName.set(key, [...(byName.get(key) ?? []), e]);
    }
    const pairing = this.bridge.pairing;
    return {
      sowel: this.link.online,
      refused: this.link.refused,
      listed: this.link.equipments !== null,
      paired: this.bridge.paired,
      ...(this.bridge.error && { error: this.bridge.error }),
      pairing: pairing.open ? { ...pairing, secondsLeft: Math.max(0, Math.ceil((pairing.until! - Date.now()) / 1000)) } : pairing,
      equipments: catalog
        .map((e): EquipmentView => {
          const saved = this.config.entries.get(e.id);
          const other = saved?.exposed ? byName.get(collisionKey(this.nameOf(e)))?.find((o) => o.id !== e.id) : undefined;
          return {
            id: e.id,
            name: e.name,
            zone: e.zone,
            kind: e.kind,
            openRefused: e.openRefused,
            exposed: saved?.exposed ?? false,
            voiceName: saved?.voiceName ?? null,
            effectiveName: this.nameOf(e),
            reachable: this.reachable(e.id),
            ...(other && { conflictWith: { name: other.name, zone: other.zone } }),
          };
        })
        .sort((a, b) => a.zone.localeCompare(b.zone) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    };
  }

  update(id: string, input: { exposed: boolean; voiceName: string | null }): void {
    const e = this.catalog().get(id);
    if (!e) throw new ServiceError(404, "unknown_equipment", "Unknown equipment");
    const voiceName = (input.voiceName ?? "").trim() || null;
    if (voiceName !== null && utf8Length(voiceName) > MAX_NAME_BYTES) {
      throw new ServiceError(400, "name_too_long", `The voice name is too long: ${MAX_NAME_BYTES} bytes at most`);
    }
    const mine = collisionKey(effectiveName(e.name, voiceName));
    for (const o of this.catalog().values()) {
      if (o.id === id || !this.config.entries.get(o.id)?.exposed || collisionKey(this.nameOf(o)) !== mine) continue;
      throw new ServiceError(409, "name_taken", `The name "${effectiveName(e.name, voiceName)}" is already used`, {
        name: effectiveName(e.name, voiceName),
        with: { name: o.name, zone: o.zone },
      });
    }
    if (input.exposed || voiceName !== null) {
      const entry: Entry = { exposed: input.exposed, voiceName, name: e.name, zone: e.zone, kind: e.kind, position: e.position };
      this.config.entries.set(id, entry);
    } else {
      this.config.entries.delete(id);
    }
    this.config.save();
    this.push();
  }

  async openPairing(): Promise<void> {
    await this.bridge.openPairing();
  }
  closePairing(): Promise<void> {
    return this.bridge.closePairing();
  }
  reset(): Promise<void> {
    return this.bridge.reset();
  }
}
