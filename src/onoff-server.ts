import "./matter-config.js";
import type { Behavior } from "@matter/main";
import { OnOffServer } from "@matter/main/behaviors/on-off";
import { Status, StatusResponseError } from "@matter/main/types";
import type { Logger } from "./log.js";
import type { Orders } from "./orders.js";

/**
 * The On/Off behavior of one exposed equipment, a class per equipment closing over its id and
 * orders (matter.js instantiates behaviors itself). Orders leave only from these handlers: the
 * MQTT to Matter direction writes the attribute with `endpoint.set()`, which never gets here.
 * Toggle becomes the explicit opposite of the attribute, which a confirmed order updates before
 * Sowel's report comes back: no message ever carries a toggle.
 */
export function createOnOffServer(id: string, orders: Orders, log: Logger): Behavior.Type {
  async function sendOrder(on: boolean): Promise<void> {
    const result = await orders.send(id, on ? "on" : "off");
    if (result.success) return;
    const message = result.error ?? "The equipment did not answer";
    // The Lighting timers call off() outside any command: the throw reaches no controller there.
    log.warn("Matter On/Off order not sent", { id, on, reason: message });
    throw new StatusResponseError(message, Status.Failure);
  }

  return class SowelOnOffServer extends OnOffServer.with("Lighting") {
    // After the order, the library's own state write is synchronous and fails if our mirror
    // (`endpoint.set`, fed by the report the order provoked) holds the lock: take it first.
    async #lockForWrite() {
      await this.context.transaction.addResources(this);
      await this.context.transaction.begin();
    }

    override async on() {
      await sendOrder(true);
      await this.#lockForWrite();
      await super.on();
    }

    override async off() {
      await sendOrder(false);
      await this.#lockForWrite();
      await super.off();
    }

    /** Unknown is mirrored as off, so the order is `on`. */
    override async toggle() {
      const target = !this.state.onOff;
      await sendOrder(target);
      await this.#lockForWrite();
      if (target) await super.on();
      else await super.off();
    }
  };
}
