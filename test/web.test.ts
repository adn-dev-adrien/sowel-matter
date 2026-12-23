import "../src/matter-config.js";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWebServer, hostAllowed, sameSecret, uiTokenProblem, type WebServer } from "../src/web.js";
import { LIGHT, rmDir, startStack, until, type Stack } from "./helpers.js";

const UI_TOKEN = "ui-secret-value";
let s: Stack;
let web: WebServer;
let port: number;

beforeAll(async () => {
  s = await startStack();
  s.sowel.equipments([LIGHT]);
  s.sowel.state(LIGHT.id, { reachable: true, on: false });
  await until(() => s.link.equipments?.size === 1 && s.link.states.size === 1);
  web = createWebServer(s.service, { debug() {}, info() {}, warn() {}, error() {} }, ["maison.example.org"], UI_TOKEN);
  await new Promise<void>((r) => web.server.listen(0, "127.0.0.1", r));
  port = (web.server.address() as AddressInfo).port;
});
afterAll(async () => {
  web.stop();
  await s.stop();
  rmDir(s.dir);
});

function call(method: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }>((ok, fail) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => ok({ status: res.statusCode!, text, headers: res.headers }));
    });
    req.on("error", fail);
    req.end();
  });
}

/** A page's socket: every message received, and a way to wait for a state or a result. */
async function socket(path = "/ws", query = `?token=${UI_TOKEN}`, headers: Record<string, string> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}${query}`, { headers });
  const got: any[] = [];
  ws.on("message", (d) => got.push(JSON.parse(d.toString())));
  await new Promise<void>((ok, fail) => {
    ws.once("open", () => ok());
    ws.once("error", fail);
  });
  const state = () => [...got].reverse().find((m) => m.type === "state")?.state;
  await until(() => state() !== undefined, 5000, "first state");
  const ask = async (msg: object) => {
    const reqId = Math.random().toString(36).slice(2);
    ws.send(JSON.stringify({ ...msg, reqId }));
    await until(() => got.some((m) => m.type === "result" && m.reqId === reqId), 5000, "result");
    return got.find((m) => m.type === "result" && m.reqId === reqId);
  };
  return { ws, got, state, ask };
}

function refusal(path: string, query: string, headers: Record<string, string> = {}) {
  return new Promise<number>((ok) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}${query}`, { headers });
    ws.on("unexpected-response", (_r, res) => ok(res.statusCode!));
    ws.on("open", () => ok(101));
    ws.on("error", () => {});
  });
}

describe("HTTP serves the page and nothing else", () => {
  it("one self-contained page, with relative URLs only, at any base path", async () => {
    for (const path of ["/", "/services/abc/ui/"]) {
      const r = await call("GET", path);
      expect(r.status).toBe(200);
      expect(r.text).toContain("<html");
      expect(r.text.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "")).not.toMatch(/(src|href)=["']?(https?:)?\/\//i);
    }
    expect((await call("GET", "/")).text).toContain('new URL("ws",location.href)');
  });

  it("the old HTTP API is gone, and nothing sensitive is served", async () => {
    for (const [m, p] of [["GET", "/api/state"], ["PUT", `/api/equipments/${LIGHT.id}`], ["POST", "/api/pairing/open"], ["GET", "/config.json"], ["GET", "/ws"]] as const) {
      expect((await call(m, p)).status).toBe(404);
    }
    expect(s.service.view().pairing.open).toBe(false);
  });
});

describe("the page socket", () => {
  it("refuses a missing or wrong token, accepts the right one", async () => {
    expect(await refusal("/ws", "")).toBe(401);
    expect(await refusal("/ws", "?token=nope")).toBe(401);
    expect(await refusal("/ws", `?token=${UI_TOKEN}x`)).toBe(401);
    expect(await refusal("/services/abc/ui/ws", `?token=${UI_TOKEN}`)).toBe(101);
    expect(await refusal("/other", `?token=${UI_TOKEN}`)).toBe(404);
  });

  it("sends the state on connection, with no code while pairing is closed", async () => {
    const c = await socket();
    expect(c.state()).toMatchObject({ sowel: true, refused: false, listed: true, paired: false, pairing: { open: false } });
    expect(c.state().equipments).toEqual([expect.objectContaining({ id: LIGHT.id, exposed: false, reachable: true })]);
    expect(JSON.stringify(c.got)).not.toMatch(/MT:|manualCode|qrSvg|swa_test/);
    c.ws.close();
  });

  it("exposes an equipment, refuses a bad name with the reason, and pushes the new state", async () => {
    const c = await socket();
    const bad = await c.ask({ type: "setEquipment", id: LIGHT.id, exposed: true, voiceName: "x".repeat(40) });
    expect(bad).toMatchObject({ ok: false, error: "name_too_long" });
    expect(await c.ask({ type: "setEquipment", id: LIGHT.id, exposed: "yes" })).toMatchObject({ ok: false, error: "invalid" });
    expect(await c.ask({ type: "nonsense" })).toMatchObject({ ok: false, error: "invalid" });
    expect(await c.ask({ type: "setEquipment", id: "unknown", exposed: true })).toMatchObject({ ok: false, error: "unknown_equipment" });
    expect(await c.ask({ type: "setEquipment", id: LIGHT.id, exposed: true, voiceName: "Salon" })).toMatchObject({ ok: true });
    await until(() => c.state().equipments[0].voiceName === "Salon", 5000, "pushed state");
    expect(c.state().equipments[0]).toMatchObject({ exposed: true, effectiveName: "Salon" });
    c.ws.close();
  });

  it("sends the pairing codes only while the window is open, and to every socket", async () => {
    const a = await socket();
    const b = await socket();
    expect(await a.ask({ type: "pairing", action: "open" })).toMatchObject({ ok: true });
    await until(() => b.state().pairing.open === true, 5000, "second socket told");
    expect(b.state().pairing).toMatchObject({ open: true, manualCode: expect.stringMatching(/^\d{11}$/) });
    expect(await a.ask({ type: "pairing", action: "close" })).toMatchObject({ ok: true });
    await until(() => b.state().pairing.open === false, 5000, "closed");
    const after = b.got.length;
    const late = await socket();
    expect(JSON.stringify([late.state(), ...b.got.slice(after)])).not.toMatch(/manualCode|qrSvg/);
    for (const c of [a, b, late]) c.ws.close();
  });

  it("caps a message", async () => {
    const c = await socket();
    const closed = new Promise<number>((ok) => c.ws.on("close", ok));
    c.ws.send(JSON.stringify({ type: "setEquipment", id: LIGHT.id, exposed: true, voiceName: "x".repeat(50_000) }));
    expect(await closed).toBe(1009);
    expect((await call("GET", "/")).status).toBe(200);
  });

  it("refuses a browser page of another site (Origin) and a host name that is not the machine's (DNS rebinding)", async () => {
    expect(await refusal("/ws", `?token=${UI_TOKEN}`, { origin: "http://evil.example.com" })).toBe(403);
    expect(await refusal("/ws", `?token=${UI_TOKEN}`, { origin: `http://127.0.0.1:${port}` })).toBe(101);
    expect(await refusal("/ws", `?token=${UI_TOKEN}`, { host: `attacker.example.com:${port}` })).toBe(403);
    expect((await call("GET", "/", { host: `attacker.example.com:${port}` })).status).toBe(403);
    expect((await call("GET", "/", { host: "maison.example.org" })).status).toBe(200); // ALLOWED_HOSTS
  });
});

describe("UI token", () => {
  it("the page is never served without one: the factory throws, and the service refuses a missing, short or placeholder token", () => {
    expect(() => createWebServer(s.service, { debug() {}, info() {}, warn() {}, error() {} }, [], "")).toThrow();
    for (const bad of [undefined, "", "short", "replace-with-a-long-random-secret", "CHANGE-ME", "a".repeat(23)]) {
      expect(uiTokenProblem(bad)).toEqual(expect.any(String));
    }
    expect(uiTokenProblem("a".repeat(24))).toBeNull();
  });

  it("the page answers Referrer-Policy: no-referrer", async () => {
    expect((await call("GET", "/")).headers["referrer-policy"]).toBe("no-referrer");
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

describe("sameSecret", () => {
  it("compares whole values of any length", () => {
    expect(sameSecret("abc", "abc")).toBe(true);
    expect(sameSecret("abc", "abd")).toBe(false);
    expect(sameSecret("abc", "abcd")).toBe(false);
    expect(sameSecret("", "abc")).toBe(false);
  });
});
