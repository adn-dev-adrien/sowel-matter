import { resolve } from "node:path";
import { Bridge } from "./bridge.js";
import { ConfigStore } from "./config.js";
import { Link } from "./link.js";
import { createLogger } from "./log.js";
import { Service } from "./service.js";
import { createWebServer, uiTokenProblem } from "./web.js";

const log = createLogger();
// "" counts as unset: compose passes an empty string for a blank variable.
const dataDir = resolve(process.env.DATA_DIR || "data");
const webPort = Number(process.env.PORT || 8083);
const matterPort = Number(process.env.MATTER_PORT || 5540);

const sowelUrl = process.env.SOWEL_URL || "";
const sowelToken = process.env.SOWEL_TOKEN || "";
if (!sowelUrl || !sowelToken) {
  log.error("SOWEL_URL and SOWEL_TOKEN are required");
  process.exit(1);
}
const uiToken = process.env.UI_TOKEN || "";
const tokenProblem = uiTokenProblem(uiToken);
if (tokenProblem) {
  log.error(`${tokenProblem}. Generate one with: openssl rand -hex 32`);
  process.exit(1);
}
const link = new Link({ url: sowelUrl, token: sowelToken, log });
const bridge = new Bridge({ port: matterPort, storageDir: resolve(dataDir, "matter"), orders: link, log });
const service = new Service(link, bridge, new ConfigStore(dataDir, log), log);
const web = createWebServer(service, log, (process.env.ALLOWED_HOSTS ?? "").split(","), uiToken);

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info("Shutting down");
  web.stop();
  await link.close().catch(() => {});
  await bridge.stop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

web.server.listen(webPort, () => log.info("Page ready", { port: webPort }));
await bridge.start();
