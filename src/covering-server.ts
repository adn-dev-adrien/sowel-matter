import "./matter-config.js";
import type { Behavior } from "@matter/main";
import {
  type MovementDirection,
  type MovementType,
  WindowCoveringServer,
} from "@matter/main/behaviors/window-covering";
import { WindowCovering } from "@matter/main/clusters/window-covering";
import { Status, StatusResponseError } from "@matter/main/types";
import type { Command, Orders } from "./orders.js";

const STOPPED = WindowCovering.MovementStatus.Stopped;

/** Matter: hundredths of a percent, 0 = open. MQTT: 0-100, 100 = open. */
export const matterToMqttPosition = (percent100ths: number): number => Math.round((10000 - percent100ths) / 100);
export const mqttToMatterPosition = (position: number): number => Math.round((100 - position) * 100);

/**
 * The Window Covering behaviors of one shutter or gate. matter.js 0.18.2 runs `handleMovement` as
 * an unawaited background worker, so a failure thrown there never becomes the command's status:
 * the order leaves from the command handlers, awaited, BEFORE the library touches its state.
 * `handleMovement` does nothing: its default would jump the current position to the target; the
 * position only moves when the recipe reports it.
 */
export function createCoveringServer(id: string, orders: Orders, positionAware: boolean): Behavior.Type {
  const run = async (command: Command, position?: number): Promise<void> => {
    const result = await orders.send(id, command, position);
    if (!result.success) {
      throw new StatusResponseError(result.error ?? "The equipment did not answer", Status.Failure);
    }
  };
  // After the order, the library's state writes are synchronous: take the lock first (see on/off).
  const lock = async (behavior: {
    context: { transaction: { addResources(r: never): Promise<void>; begin(): Promise<void> } };
  }) => {
    await behavior.context.transaction.addResources(behavior as never);
    await behavior.context.transaction.begin();
  };
  const settle = (state: { operationalStatus: unknown }) => {
    state.operationalStatus = { global: STOPPED, lift: STOPPED, tilt: STOPPED };
  };

  if (positionAware) {
    return class SowelCoveringServer extends WindowCoveringServer.with("Lift", "PositionAwareLift") {
      override async upOrOpen() {
        await run("open");
        await lock(this);
        await super.upOrOpen();
      }
      override async downOrClose() {
        await run("close");
        await lock(this);
        await super.downOrClose();
      }
      override async stopMotion() {
        await run("stop");
        await lock(this);
        await super.stopMotion();
      }
      override async goToLiftPercentage(request: WindowCovering.GoToLiftPercentageRequest) {
        await run("position", matterToMqttPosition(request.liftPercent100thsValue));
        await lock(this);
        await super.goToLiftPercentage(request);
      }
      override handleMovement(_t: MovementType, _r: boolean, _d: MovementDirection, _p?: number) {
        settle(this.state);
      }
    };
  }

  return class SowelLiftOnlyCoveringServer extends WindowCoveringServer.with("Lift") {
    override async upOrOpen() {
      await run("open");
      await lock(this);
      await super.upOrOpen();
    }
    override async downOrClose() {
      await run("close");
      await lock(this);
      await super.downOrClose();
    }
    override async stopMotion() {
      await run("stop");
      await lock(this);
      await super.stopMotion();
    }
    override handleMovement(_t: MovementType, _r: boolean, _d: MovementDirection, _p?: number) {
      settle(this.state);
    }
  };
}
