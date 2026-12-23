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

/** Matter: hundredths of a percent, 0 = open. Sowel: 0-100, 100 = open. */
export const matterToSowelPosition = (percent100ths: number): number => Math.round((10000 - percent100ths) / 100);
export const sowelToMatterPosition = (position: number): number => Math.round((100 - position) * 100);

/**
 * The Window Covering behaviors of one shutter or gate. matter.js 0.18.2 runs `handleMovement` as
 * an unawaited background worker, so a failure thrown there never becomes the command's status:
 * the order leaves from the command handlers, awaited, BEFORE the library touches its state.
 * `handleMovement` does nothing: its default would jump the current position to the target; the
 * position only moves when Sowel reports it.
 * A gate takes only open and close from Sowel: a go-to-percent at either end is translated to
 * that order, a middle value and Stop are refused here as a Matter failure, with no request.
 */
export function createCoveringServer(id: string, orders: Orders, positionAware: boolean, gate = false): Behavior.Type {
  const run = async (command: Command, position?: number): Promise<void> => {
    const result = await orders.send(id, command, position);
    if (!result.success) {
      throw new StatusResponseError(result.error ?? "The equipment did not answer", Status.Failure);
    }
  };
  const onlyEnds = (what: string): never => {
    throw new StatusResponseError(`A gate cannot ${what}: only fully open or fully closed`, Status.Failure);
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
        if (gate) onlyEnds("stop");
        await run("stop");
        await lock(this);
        await super.stopMotion();
      }
      override async goToLiftPercentage(request: WindowCovering.GoToLiftPercentageRequest) {
        const p = request.liftPercent100thsValue;
        if (!gate) await run("position", matterToSowelPosition(p));
        else if (p === 0) await run("open");
        else if (p === 10000) await run("close");
        else onlyEnds("stop half way");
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
