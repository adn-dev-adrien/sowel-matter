import "./matter-config.js";
import type { Behavior } from "@matter/main";
import { OnOffServer } from "@matter/main/behaviors/on-off";
import { Status, StatusResponseError } from "@matter/main/types";
import type { Logger } from "./log.js";
import type { Orders } from "./orders.js";

/**
 * The On/Off behavior of one exposed equipment, a class per equipment closing over its id and
 * orders (matter.js instantiates behaviors itself). Orders leave only from these handlers: the
 * Sowel to Matter direction writes the attribute with `endpoint.set()`, which never gets here.
 * Toggle is the `toggle` intent: Sowel sends the explicit opposite of its own state, never a TOGGLE order.
 */
export function createOnOffServer(id: string, orders: Orders, log: Logger): Behavior.Type {
  async function sendOrder(command: "on" | "off" | "toggle"): Promise<void> {
    const result = await orders.send(id, command);
    if (result.success) return;
    const message = result.error ?? "The equipment did not answer";
    // The Lighting timers call off() outside any command: the throw reaches no controller there.
    log.warn("Matter On/Off order not sent", { id, command, reason: message });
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
      await sendOrder("on");
      await this.#lockForWrite();
      await super.on();
    }

    override async off() {
      await sendOrder("off");
      await this.#lockForWrite();
      await super.off();
    }

    /** Sowel reads its own state and sends the explicit opposite; the mirror follows the attribute (unknown shows as off). */
    override async toggle() {
      const target = !this.state.onOff;
      await sendOrder("toggle");
      await this.#lockForWrite();
      if (target) await super.on();
      else await super.off();
    }
  };
}
