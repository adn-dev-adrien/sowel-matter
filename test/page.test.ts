import "../src/matter-config.js";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWebServer } from "../src/web.js";
import { LIGHT, rmDir, SHUTTER, startStack, until, type Stack } from "./helpers.js";

// The page's own script, run in jsdom against the real API: no browser is started.
let s: Stack;
let web: Server;
let base: string;
const XSS = { ...SHUTTER, name: '<img src=x onerror="window.pwned=1">', zone: '"><b>zone</b>' };

beforeAll(async () => {
  s = await startStack();
  await s.recipe.equipments([LIGHT, XSS]);
  for (const e of [LIGHT, XSS]) await s.recipe.state(e.id, { reachable: true, on: false, position: 100 });
  await until(() => s.link.equipments?.size === 2 && s.link.states.size === 2);
  web = createWebServer(s.service, { debug() {}, info() {}, warn() {}, error() {} });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
});
afterAll(async () => {
  web.closeAllConnections();
  web.close();
  await s.stop();
  rmDir(s.dir);
});

async function open() {
  const dom = await JSDOM.fromURL(base, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(w) {
      const win = w as unknown as Record<string, unknown>;
      Object.defineProperty(w.navigator, "language", { value: "fr-FR" });
      win.fetch = (u: string, o: RequestInit = {}) =>
        fetch(new URL(u, base), { ...o, headers: { ...(o.headers as object), Origin: base } });
      win.CSS ??= { escape: (x: string) => x.replace(/[^\w-]/g, "\\$&") };
    },
  });
  await until(() => dom.window.document.querySelectorAll("#list .eq").length === 2, 5000, "rows");
  return dom;
}

describe("the page", () => {
  it("shows the state in French, and escapes every name", async () => {
    const { window } = await open();
    const doc = window.document;
    expect(doc.documentElement.lang).toBe("fr");
    expect(doc.getElementById("tags")!.textContent).toContain("Mosquitto connecté");
    expect(doc.getElementById("tags")!.textContent).toContain("Non appairé");
    expect(doc.getElementById("pair")!.textContent).toContain("Autoriser l’appairage (10 min)");
    expect(doc.querySelector("#list img")).toBeNull();
    expect(doc.getElementById("list")!.textContent).toContain('<img src=x onerror="window.pwned=1">');
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
    window.close();
  });

  it("exposes through the switch, refuses a bad name in place, and shows the code only when opened", async () => {
    const { window } = await open();
    const doc = window.document;
    const row = () => doc.querySelector(`#list .eq[data-id="${LIGHT.id}"]`)!;
    (row().querySelector(".sw") as HTMLButtonElement).click();
    await until(() => row().querySelector(".sw")!.getAttribute("aria-checked") === "true", 5000, "exposed");
    expect(row().textContent).toContain("« Alexa, allume Lampe »");

    const input = row().querySelector("input") as HTMLInputElement;
    input.value = "x".repeat(40);
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await until(() => row().querySelector(".hint.bad") !== null, 5000, "error shown");
    expect((row().querySelector("input") as HTMLInputElement).value).toBe("x".repeat(40)); // typing kept
    expect(row().querySelector(".hint.bad")!.textContent).toContain("32 octets");

    (doc.getElementById("open") as HTMLButtonElement).click();
    await until(() => doc.querySelector("#pair .code") !== null, 5000, "code shown");
    expect(doc.querySelector("#pair img.qr")).not.toBeNull();
    (doc.getElementById("stop") as HTMLButtonElement).click();
    await until(() => doc.querySelector("#pair .code") === null, 5000, "code hidden");
    window.close();
  });

  it("a poll never replaces a field being typed in", async () => {
    const { window } = await open();
    const doc = window.document;
    const input = doc.querySelector("#list .eq input") as HTMLInputElement;
    input.focus();
    input.value = "en cours de frappe";
    await s.recipe.state(LIGHT.id, { reachable: false }); // changes the row: the next poll would re-render
    await new Promise((r) => setTimeout(r, 2600));
    expect(doc.activeElement).toBe(input);
    expect(input.value).toBe("en cours de frappe");
    window.close();
  }, 15000);
});
