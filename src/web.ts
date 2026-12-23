import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP, type Socket } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { errMessage, type Logger } from "./log.js";
import { Service, ServiceError } from "./service.js";

const MAX_MESSAGE = 4096;
const TICK_MS = 1000;
const PAGE = readFileSync(new URL("../public/index.html", import.meta.url));
const LOCAL_SUFFIXES = [".local", ".lan", ".home.arpa"];

/**
 * DNS rebinding: a page on another site can point its own name at this machine and read the
 * state, which holds the pairing code. Only names that can only mean "this network" are served:
 * an IP address, `localhost`, a single-label name, a local suffix, or one listed by the owner.
 */
export function hostAllowed(header: string | undefined, extra: readonly string[]): boolean {
  if (!header) return false;
  const host = (header.startsWith("[") ? header.slice(0, header.indexOf("]") + 1) : header.replace(/:\d+$/, "")).toLowerCase();
  const bare = host.replace(/^\[|\]$/g, "");
  return (
    isIP(bare) !== 0 ||
    host === "localhost" ||
    !host.includes(".") ||
    LOCAL_SUFFIXES.some((s) => host.endsWith(s)) ||
    extra.includes(host)
  );
}

const PLACEHOLDER_TOKENS = ["replace-with-a-long-random-secret", "CHANGE-ME"];

/** Why `UI_TOKEN` cannot guard the page, or null. The page can open pairing: no token, no service. */
export function uiTokenProblem(token: string | undefined): string | null {
  if (!token) return "UI_TOKEN is required";
  if (PLACEHOLDER_TOKENS.includes(token)) return "UI_TOKEN is still the placeholder from the example";
  if (token.length < 24) return "UI_TOKEN must be at least 24 characters";
  return null;
}

/** Constant-time equality of two secrets of any length. */
export function sameSecret(a: string, b: string): boolean {
  const h = (x: string) => createHash("sha256").update(x).digest();
  return timingSafeEqual(h(a), h(b));
}

/** A browser page of another site must not drive this one: its Origin, when there is one, is this very host. */
function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true; // Sowel's proxy and non-browser clients send none
  try {
    return new URL(origin).host.toLowerCase() === req.headers.host?.toLowerCase();
  } catch {
    return false;
  }
}

function send(res: ServerResponse, status: number, body: object | Buffer, type = "application/json"): void {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": `${type}; charset=utf-8`,
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(data);
}

export interface WebServer {
  server: Server;
  /** Ends the page's sockets and its timer; call before `server.close()`. */
  stop(): void;
}

/**
 * The page and its socket. HTTP serves the static page and nothing else; everything the page reads
 * or changes goes over one WebSocket (`<base>/ws`), which needs `?token=` equal to `uiToken`. Sowel's proxy forwards the path as the browser asked it (`/services/<id>/ui/...`)
 * and adds the token to the socket only, so the page lives at any path ending in `/` and the
 * socket at any path ending in `/ws`.
 */
export function createWebServer(service: Service, log: Logger, allowedHosts: readonly string[] = [], uiToken: string): WebServer {
  if (!uiToken) throw new Error("createWebServer needs a UI token"); // an empty one would match an empty ?token=
  const extra = allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });
  let last = "";

  const stateMessage = () => JSON.stringify({ type: "state", state: service.view() });
  /** Pushes the state when something other than the countdown changed. */
  function broadcast(force = false): void {
    if (wss.clients.size === 0) return;
    const text = stateMessage();
    const sig = text.replace(/"secondsLeft":\d+,?/, "");
    if (!force && sig === last) return;
    last = sig;
    for (const c of wss.clients) if (c.readyState === c.OPEN) c.send(text);
  }
  const tick = setInterval(() => broadcast(), TICK_MS);
  tick.unref();

  async function handle(ws: WebSocket, raw: string): Promise<void> {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    const reqId = typeof m.reqId === "string" || typeof m.reqId === "number" ? m.reqId : undefined;
    const reply = (body: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: "result", reqId, ...body }));
    try {
      if (m.type === "setEquipment") {
        if (typeof m.id !== "string" || typeof m.exposed !== "boolean" || (m.voiceName != null && typeof m.voiceName !== "string")) {
          throw new ServiceError(400, "invalid", "Expected { id: string, exposed: boolean, voiceName: string | null }");
        }
        service.update(m.id, { exposed: m.exposed, voiceName: (m.voiceName as string | null | undefined) ?? null });
      } else if (m.type === "pairing" && (m.action === "open" || m.action === "close" || m.action === "reset")) {
        if (m.action === "open") await service.openPairing();
        else if (m.action === "close") await service.closePairing();
        else await service.reset();
      } else {
        throw new ServiceError(400, "invalid", "Unknown message");
      }
      reply({ ok: true });
    } catch (err) {
      if (err instanceof ServiceError) reply({ ok: false, error: err.code, message: err.message, ...err.extra });
      else {
        log.error("Request failed", { reason: errMessage(err) });
        reply({ ok: false, error: "internal", message: "Internal error" });
      }
    }
    broadcast(true);
  }

  wss.on("connection", (ws) => {
    ws.on("message", (data) => void handle(ws, data.toString()));
    ws.on("error", () => {});
    ws.send(stateMessage());
  });

  const server = createServer((req, res) => {
    if (!hostAllowed(req.headers.host, extra)) return send(res, 403, { error: "forbidden", message: "Unknown host name" });
    const path = (req.url ?? "/").split("?")[0]!;
    if (req.method === "GET" && path.endsWith("/")) return send(res, 200, PAGE, "text/html");
    send(res, 404, { error: "not_found", message: "Not found" });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://x");
    const refuse = (code: number, text: string) => {
      socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (!hostAllowed(req.headers.host, extra) || !originAllowed(req)) return refuse(403, "Forbidden");
    if (!url.pathname.endsWith("/ws")) return refuse(404, "Not Found");
    if (!sameSecret(url.searchParams.get("token") ?? "", uiToken)) return refuse(401, "Unauthorized");
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  return {
    server,
    stop() {
      clearInterval(tick);
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
