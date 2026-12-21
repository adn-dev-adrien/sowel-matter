import { chmodSync, mkdirSync } from "node:fs";
import type { Logger } from "./log.js";

export type MatterJs = typeof import("@matter/main");

let configured = false;
let loaded: MatterJs | undefined;
let loggingInstalled = false;
/** The logger the matter.js destination writes to: the latest one given to `loadMatterJs`. */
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
 * Load matter.js as a service inside our process. Its Node.js defaults are fixed the first time
 * `@matter/main` is imported, so they are set before that import: no argv/env/config file, no
 * process hooks (we own SIGTERM and the exit code), files under `storageDir`, logs through ours.
 */
export async function loadMatterJs(logger: Logger, storageDir: string): Promise<MatterJs> {
  if (!configured) {
    const { config } = await import("@matter/nodejs/config");
    if (!config.isInitialized) {
      config.trapProcessSignals = false;
      config.trapUnhandledErrors = false;
      config.setProcessExitCodeOnError = false;
      config.loadProcessArgv = false;
      config.loadProcessEnv = false;
      config.loadConfigFile = false;
    }
    configured = true;
  }
  loaded ??= await import("@matter/main");
  const matter = loaded;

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
  return matter;
}

/**
 * The node's root endpoint with a commissioning behavior that stays silent: by default
 * `initiateCommissioning()` prints the passcode, discriminator, manual code and an ASCII QR code,
 * which would copy the pairing secret into the container logs.
 */
export function quietRootEndpoint(matter: MatterJs): MatterJs["ServerNode"]["RootEndpoint"] {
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
