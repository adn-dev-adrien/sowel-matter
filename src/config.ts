import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Kind } from "./endpoints.js";
import { errMessage, type Logger } from "./log.js";

export const KINDS: readonly Kind[] = ["light", "plug", "cover", "gate"];

/**
 * What the owner chose for one equipment, plus the last description the recipe gave of it: that
 * copy lets the bridge come back with the same endpoints before the recipe has said anything.
 */
export interface Entry {
  exposed: boolean;
  voiceName: string | null;
  name: string;
  zone: string;
  kind: Kind;
  position: boolean;
}

function parseEntry(raw: unknown): Entry | null {
  const e = raw as Partial<Entry> | null;
  if (!e || typeof e !== "object") return null;
  if (typeof e.exposed !== "boolean" || typeof e.name !== "string" || typeof e.zone !== "string") return null;
  if (!KINDS.includes(e.kind as Kind) || typeof e.position !== "boolean") return null;
  if (e.voiceName !== null && typeof e.voiceName !== "string") return null;
  return { exposed: e.exposed, voiceName: e.voiceName, name: e.name, zone: e.zone, kind: e.kind as Kind, position: e.position };
}

/** `config.json`: written atomically; an unreadable file is kept aside and the service starts with nothing exposed. */
export class ConfigStore {
  readonly entries = new Map<string, Entry>();
  private readonly path: string;

  constructor(
    private readonly dir: string,
    private readonly log: Logger,
  ) {
    this.path = resolve(dir, "config.json");
    this.load();
  }

  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.path, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.setAside(errMessage(err));
      return;
    }
    try {
      const parsed = JSON.parse(text) as { equipments?: unknown };
      if (!parsed || typeof parsed.equipments !== "object" || parsed.equipments === null) throw new Error("no equipments object");
      for (const [id, raw] of Object.entries(parsed.equipments)) {
        const entry = parseEntry(raw);
        if (entry) this.entries.set(id, entry);
        else this.log.warn("config.json: an entry was ignored", { id });
      }
    } catch (err) {
      this.entries.clear();
      this.setAside(errMessage(err));
    }
  }

  private setAside(reason: string): void {
    const aside = `${this.path}.bad-${Date.now()}`;
    try {
      renameSync(this.path, aside);
    } catch {
      // nothing more to do: the next save overwrites it
    }
    this.log.error("config.json is unreadable: kept aside, nothing is exposed", { reason, aside });
  }

  save(): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ equipments: Object.fromEntries(this.entries) }, null, 2));
    renameSync(tmp, this.path);
  }
}
