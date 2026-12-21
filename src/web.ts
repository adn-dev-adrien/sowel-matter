import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { errMessage, type Logger } from "./log.js";
import { Service, ServiceError } from "./service.js";

const MAX_BODY = 4096;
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

/** Writes come only from this page: JSON, and an Origin whose host is the one the request was sent to. */
export function writeAllowed(req: IncomingMessage): boolean {
  if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return false;
  try {
    return new URL(req.headers.origin ?? "").host.toLowerCase() === req.headers.host?.toLowerCase();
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
    // An error may leave an unread body behind: do not reuse that connection.
    ...(status >= 400 && { Connection: "close" }),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(data);
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(new ServiceError(413, "too_large", "Body too large"));
      } else if (size <= MAX_BODY) chunks.push(c);
    });
    req.on("end", () => {
      try {
        ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : {});
      } catch {
        fail(new ServiceError(400, "invalid", "Invalid JSON"));
      }
    });
    req.on("error", fail);
  });
}

export function createWebServer(service: Service, log: Logger, allowedHosts: readonly string[] = []): Server {
  const extra = allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0]!;
    if (req.method === "GET" && path === "/") return send(res, 200, PAGE, "text/html");
    if (req.method === "GET" && path === "/api/state") return send(res, 200, service.view());

    const equipment = /^\/api\/equipments\/([A-Za-z0-9-]{1,64})$/.exec(path);
    const pairing = /^\/api\/pairing\/(open|close|reset)$/.exec(path);
    if (!((req.method === "PUT" && equipment) || (req.method === "POST" && pairing))) {
      return send(res, 404, { error: "not_found", message: "Not found" });
    }
    if (!writeAllowed(req)) return send(res, 403, { error: "forbidden", message: "Writes come from the page only" });

    if (equipment) {
      const body = (await readJson(req)) as { exposed?: unknown; voiceName?: unknown } | null;
      if (!body || typeof body.exposed !== "boolean" || (body.voiceName != null && typeof body.voiceName !== "string")) {
        throw new ServiceError(400, "invalid", "Expected { exposed: boolean, voiceName: string | null }");
      }
      service.update(equipment[1]!, { exposed: body.exposed, voiceName: (body.voiceName as string | null | undefined) ?? null });
    } else {
      await readJson(req);
      if (pairing![1] === "open") await service.openPairing();
      else if (pairing![1] === "close") await service.closePairing();
      else await service.reset();
    }
    send(res, 200, service.view());
  }

  return createServer((req, res) => {
    if (!hostAllowed(req.headers.host, extra)) return send(res, 403, { error: "forbidden", message: "Unknown host name" });
    route(req, res).catch((err: unknown) => {
      if (err instanceof ServiceError) return send(res, err.status, { error: err.code, message: err.message, ...err.extra });
      log.error("Request failed", { reason: errMessage(err) });
      send(res, 500, { error: "internal", message: "Internal error" });
    });
  });
}
