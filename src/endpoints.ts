import "./matter-config.js";
import { Endpoint } from "@matter/main";
import { BridgedDeviceBasicInformationServer } from "@matter/main/behaviors/bridged-device-basic-information";
import { WindowCovering } from "@matter/main/clusters/window-covering";
import { OnOffLightDevice } from "@matter/main/devices/on-off-light";
import { OnOffPlugInUnitDevice } from "@matter/main/devices/on-off-plug-in-unit";
import { WindowCoveringDevice } from "@matter/main/devices/window-covering";
import { createCoveringServer } from "./covering-server.js";
import type { Logger } from "./log.js";
import { createOnOffServer } from "./onoff-server.js";
import type { Orders } from "./orders.js";

export type Kind = "light" | "plug" | "cover" | "gate";

/** What the recipe says about the equipment, in Matter's terms. */
export type MirroredState =
  | { kind: "onoff"; on: boolean }
  /** Lift in 100ths of a percent (0 = open, 10000 = closed); null = unknown. */
  | { kind: "lift"; percent100ths: number | null };

export interface EndpointSpec {
  id: string;
  kind: Kind;
  label: string;
  reachable: boolean;
  state: MirroredState;
  /** A cover that reports a position (PositionAwareLift). Gates always do: that is how open/closed shows. */
  positionAware: boolean;
  orders: Orders;
  log: Logger;
}

export interface BridgedEndpoint {
  endpoint: Endpoint;
  setLabel(label: string): Promise<void>;
  setReachable(reachable: boolean): Promise<void>;
  mirror(state: MirroredState): Promise<void>;
}

/** matter.js endpoint ids are plain identifiers; the endpoint number is kept by matter.js from this id. */
export const endpointIdFor = (id: string): string => `eq-${id.replace(/-/g, "")}`;

const PRODUCT_NAME: Record<Kind, string> = {
  light: "Sowel light",
  plug: "Sowel plug",
  cover: "Sowel shutter",
  gate: "Sowel gate",
};

export function createBridgedEndpoint(spec: EndpointSpec): BridgedEndpoint {
  const { id: equipmentId, kind } = spec;
  const compact = equipmentId.replace(/-/g, "");
  const info = {
    nodeLabel: spec.label,
    productName: PRODUCT_NAME[kind],
    reachable: spec.reachable,
    serialNumber: `sowel-${compact.slice(0, 26)}`,
    uniqueId: compact.slice(0, 32),
  };
  const id = endpointIdFor(equipmentId);

  let endpoint: Endpoint;
  let currentLabel = spec.label;
  let currentReachable = spec.reachable;

  if (kind === "light" || kind === "plug") {
    const server = createOnOffServer(equipmentId, spec.orders, spec.log);
    endpoint = new Endpoint(
      (kind === "light" ? OnOffLightDevice : OnOffPlugInUnitDevice).with(BridgedDeviceBasicInformationServer, server),
      { id, bridgedDeviceBasicInformation: info, onOff: { onOff: spec.state.kind === "onoff" && spec.state.on } } as never,
    );
  } else {
    const isGate = kind === "gate";
    const server = createCoveringServer(equipmentId, spec.orders, spec.positionAware);
    const position = spec.state.kind === "lift" ? spec.state.percent100ths : null;
    const covering = {
      type: isGate ? WindowCovering.WindowCoveringType.Unknown : WindowCovering.WindowCoveringType.Rollershade,
      endProductType: isGate
        ? WindowCovering.EndProductType.Unknown
        : WindowCovering.EndProductType.RollerShutter,
      ...(spec.positionAware && {
        currentPositionLiftPercent100ths: position,
        targetPositionLiftPercent100ths: position,
      }),
    };
    endpoint = new Endpoint(WindowCoveringDevice.with(BridgedDeviceBasicInformationServer, server), {
      id,
      bridgedDeviceBasicInformation: info,
      windowCovering: covering,
    } as never);
  }

  return {
    endpoint,
    async setLabel(label) {
      if (currentLabel === label) return;
      currentLabel = label;
      await endpoint.set({ bridgedDeviceBasicInformation: { nodeLabel: label } } as never);
    },
    async setReachable(reachable) {
      if (currentReachable === reachable) return;
      currentReachable = reachable;
      await endpoint.set({ bridgedDeviceBasicInformation: { reachable } } as never);
    },
    async mirror(state) {
      // Compared with what the endpoint holds now, not with what was last mirrored: a Matter
      // command moves the attribute without the recipe's say, and its next report must put it back.
      const current = endpoint.state as unknown as {
        onOff?: { onOff: boolean };
        windowCovering?: { currentPositionLiftPercent100ths: number | null };
      };
      if (state.kind === "onoff") {
        if (current.onOff?.onOff !== state.on) await endpoint.set({ onOff: { onOff: state.on } } as never);
        return;
      }
      if (!spec.positionAware) return;
      if (current.windowCovering?.currentPositionLiftPercent100ths === state.percent100ths) return;
      await endpoint.set({
        windowCovering: {
          currentPositionLiftPercent100ths: state.percent100ths,
          targetPositionLiftPercent100ths: state.percent100ths,
        },
      } as never);
    },
  };
}
