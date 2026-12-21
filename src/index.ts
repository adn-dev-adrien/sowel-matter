import { resolve } from "node:path";
import { Bridge } from "./bridge.js";
import { ConfigStore } from "./config.js";
import { Link } from "./link.js";
import { createLogger } from "./log.js";
import { Service } from "./service.js";
import { createWebServer } from "./web.js";

const log = createLogger();
// "" counts as unset: compose passes an empty string for a blank variable.
const dataDir = resolve(process.env.DATA_DIR || "data");
const webPort = Number(process.env.PORT || 8083);
const matterPort = Number(process.env.MATTER_PORT || 5540);

const link = new Link({
  url: process.env.MQTT_URL || "mqtt://localhost:1883",
  username: process.env.MQTT_USERNAME || undefined,
  password: process.env.MQTT_PASSWORD || undefined,
  log,
});
const bridge = new Bridge({ port: matterPort, storageDir: resolve(dataDir, "matter"), orders: link, log });
const service = new Service(link, bridge, new ConfigStore(dataDir, log), log);
const web = createWebServer(service, log, (process.env.ALLOWED_HOSTS ?? "").split(","));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info("Shutting down");
  web.close();
  web.closeAllConnections();
  await link.close().catch(() => {});
  await bridge.stop();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

web.listen(webPort, () => log.info("Page ready", { port: webPort }));
await bridge.start();
