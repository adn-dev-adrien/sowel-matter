import "../src/matter-config.js";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWebServer, hostAllowed } from "../src/web.js";
import { LIGHT, rmDir, startStack, until, type Stack } from "./helpers.js";

let s: Stack;
let web: Server;
let port: number;

beforeAll(async () => {
  s = await startStack();
  await s.recipe.equipments([LIGHT]);
  await s.recipe.state(LIGHT.id, { reachable: true, on: false });
  await until(() => s.link.equipments?.size === 1 && s.link.states.size === 1);
  web = createWebServer(s.service, { debug() {}, info() {}, warn() {}, error() {} }, ["maison.example.org"]);
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  port = (web.address() as AddressInfo).port;
});
afterAll(async () => {
  web.closeAllConnections();
  web.close();
  await s.stop();
  rmDir(s.dir);
});

function call(method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; text: string; json: () => any }>((ok, fail) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => ok({ status: res.statusCode!, text, json: () => JSON.parse(text) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const write = (method: string, path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  call(method, path, { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, ...headers }, JSON.stringify(body));

describe("the page and the API", () => {
  it("serves one self-contained page", async () => {
    const r = await call("GET", "/");
    expect(r.status).toBe(200);
    expect(r.text).toContain("<html");
    expect(r.text.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "")).not.toMatch(/(src|href)=["']?(https?:)?\/\//i);
  });

  it("GET /api/state lists the equipments and holds no code while closed", async () => {
    const r = await call("GET", "/api/state");
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ broker: true, sowel: true, listed: true, paired: false, pairing: { open: false } });
    expect(r.json().equipments).toEqual([expect.objectContaining({ id: LIGHT.id, exposed: false, reachable: true })]);
    expect(r.text).not.toMatch(/MT:|manualCode|qrSvg/);
  });

  it("PUT exposes an equipment, and refuses a bad name with the reason", async () => {
    const bad = await write("PUT", `/api/equipments/${LIGHT.id}`, { exposed: true, voiceName: "x".repeat(40) });
    expect(bad.status).toBe(400);
    expect(bad.json().error).toBe("name_too_long");
    const bad2 = await write("PUT", `/api/equipments/${LIGHT.id}`, { exposed: "yes" });
    expect(bad2.status).toBe(400);
    const bad3 = await write("PUT", `/api/equipments/${LIGHT.id}`, null as never);
    expect(bad3.status).toBe(400);
    const ok = await write("PUT", `/api/equipments/${LIGHT.id}`, { exposed: true, voiceName: "Salon" });
    expect(ok.status).toBe(200);
    expect(ok.json().equipments[0]).toMatchObject({ exposed: true, voiceName: "Salon", effectiveName: "Salon" });
    expect((await write("PUT", "/api/equipments/unknown", { exposed: true })).status).toBe(404);
  });

  it("serves the pairing codes only while the window is open", async () => {
    const open = await write("POST", "/api/pairing/open");
    expect(open.json().pairing).toMatchObject({ open: true, manualCode: expect.stringMatching(/^\d{11}$/) });
    expect((await call("GET", "/api/state")).text).toContain("qrSvg");
    const closed = await write("POST", "/api/pairing/close");
    expect(closed.json().pairing).toEqual({ open: false });
    expect((await call("GET", "/api/state")).text).not.toMatch(/manualCode|qrSvg/);
  });

  it("caps the body", async () => {
    const r = await write("PUT", `/api/equipments/${LIGHT.id}`, { exposed: true, voiceName: "x".repeat(50_000) });
    expect(r.status).toBe(413);
    expect((await call("GET", "/api/state")).status).toBe(200);
  });
});

describe("writes from elsewhere are refused (FR9)", () => {
  const url = `/api/equipments/${LIGHT.id}`;
  const body = JSON.stringify({ exposed: true, voiceName: null });

  it("another origin", async () => {
    const r = await call("PUT", url, { "content-type": "application/json", origin: "http://evil.example.com" }, body);
    expect(r.status).toBe(403);
    const same = await call("PUT", url, { "content-type": "application/json", origin: `http://127.0.0.1:${port + 1}` }, body);
    expect(same.status).toBe(403);
  });

  it("no origin at all", async () => {
    expect((await call("PUT", url, { "content-type": "application/json" }, body)).status).toBe(403);
    expect((await call("POST", "/api/pairing/open", { "content-type": "application/json" }, "{}")).status).toBe(403);
  });

  it("not JSON (a cross-site form post)", async () => {
    const origin = `http://127.0.0.1:${port}`;
    expect((await call("PUT", url, { "content-type": "text/plain", origin }, body)).status).toBe(403);
    expect((await call("POST", "/api/pairing/reset", { "content-type": "application/x-www-form-urlencoded", origin }, "a=1")).status).toBe(403);
    expect(s.service.view().pairing.open).toBe(false);
  });

  it("a host name that is not the machine's (DNS rebinding)", async () => {
    const r = await call("GET", "/api/state", { host: `attacker.example.com:${port}` });
    expect(r.status).toBe(403);
    const w = await write("PUT", url, { exposed: true }, { host: "attacker.example.com", origin: "http://attacker.example.com" });
    expect(w.status).toBe(403);
    expect((await call("GET", "/api/state", { host: "maison.example.org" })).status).toBe(200); // ALLOWED_HOSTS
  });
});

describe("hostAllowed", () => {
  it.each([
    ["192.168.1.20:8083", true],
    ["10.0.0.1", true],
    ["[::1]:8083", true],
    ["[fe80::1]", true],
    ["localhost:8083", true],
    ["homeserver:8083", true],
    ["homeserver.local", true],
    ["nas.lan:8083", true],
    ["box.home.arpa", true],
    ["example.com", false],
    ["a.b.example.com:8083", false],
    ["localhost.evil.com", false],
    ["evil.local.com", false],
    ["", false],
    [undefined, false],
  ])("%s -> %s", (host, expected) => {
    expect(hostAllowed(host, [])).toBe(expected);
  });
  it("accepts a listed name", () => {
    expect(hostAllowed("sowel.example.org:8083", ["sowel.example.org"])).toBe(true);
  });
});
