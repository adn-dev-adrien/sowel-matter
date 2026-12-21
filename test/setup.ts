import "../src/matter-config.js";
import { networkInterfaces } from "node:os";
import { Environment } from "@matter/main";

// Keep mDNS on the loopback interface so a test never announces itself on the owner's LAN.
// CI runners are isolated VMs where `lo` often has no multicast flag: they use their own network.
export const loopback = (): string | undefined =>
  Object.entries(networkInterfaces()).find(([, a]) => a?.some((i) => i.internal && i.family === "IPv4"))?.[0];

if (!process.env.CI && loopback()) Environment.default.vars.set("mdns.networkInterface", loopback()!);

// Each controller of a test adds exit listeners to the process.
process.setMaxListeners(50);
