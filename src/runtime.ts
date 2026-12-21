import "./matter-config.js";
import { chmodSync, mkdirSync } from "node:fs";
import * as matter from "@matter/main";
import type { Logger } from "./log.js";

let loggingInstalled = false;
/** The logger the matter.js destination writes to: the latest one given to `setupMatterJs`. */
let currentLog: Logger | undefined;

const LEVEL: Record<number, "debug" | "info" | "warn" | "error"> = {
  0: "debug",
  1: "debug", // matter.js INFO is chatty (mDNS, sessions)
  2: "info",
  3: "warn",
  4: "error",
  5: "error",
};

/**
 * Point matter.js at `storageDir` (owner only) and route its logs through ours.
 */
export function setupMatterJs(logger: Logger, storageDir: string): void {
  prepareStorageDir(storageDir);
  matter.Environment.default.vars.set("storage.path", storageDir);

  currentLog = logger;
  if (!loggingInstalled) {
    const { Logger: MatterLogger, LogDestination, LogLevel } = matter;
    delete MatterLogger.destinations["default"];
    MatterLogger.destinations["sowel"] = LogDestination({
      name: "sowel",
      level: LogLevel.NOTICE,
      write(text: string, message: { level: number }) {
        const clean = text.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? [A-Z]+ /, "");
        currentLog?.[LEVEL[message.level] ?? "debug"](clean);
      },
    });
    loggingInstalled = true;
  }
}

/**
 * The node's root endpoint with a commissioning behavior that stays silent: by default
 * `initiateCommissioning()` prints the passcode, discriminator, manual code and an ASCII QR code,
 * which would copy the pairing secret into the container logs.
 */
export function quietRootEndpoint(): typeof matter.ServerNode.RootEndpoint {
  class QuietCommissioningServer extends matter.CommissioningServer {
    override initiateCommissioning(): void {}
  }
  return matter.ServerNode.RootEndpoint.with(QuietCommissioningServer);
}

/** The storage holds the node's fabric keys: owner only, also when it already exists looser. */
export function prepareStorageDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
