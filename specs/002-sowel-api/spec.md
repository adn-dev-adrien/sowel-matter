# Spec 002: talk to Sowel through its API, as a managed service

Draft, 2026-12-23 (aligned with what Sowel ships: intents in main, managed services in 1.100, host-network services in PR #1459, assistant token in PR #1477). Supersedes the transport and deployment parts of spec 001. Version 0.1.0 was never released and
will not be: the first release follows this spec.

## Context

Sowel's core is adding two things that replace what the `matter` recipe did:

- **Managed services** (spec 238, mchacher/sowel#1429): Sowel installs and runs services from an official catalog,
  watches them, updates them, and proxies their web interface behind an admin session.
- **Intents** (mchacher/sowel#1430, spec 239): `POST /api/v1/equipments/:id/intent { intent, value? }` lets a caller
  say "open" and the core picks the order. The core applies the rules spec 001 put in the recipe: never `TOGGLE`, a
  gate impulse only when its known state calls for it, 60 s between impulses from any source, `requireConfirmation`
  honoured. The answer is `sent`, `noop`, `refused` (with a reason) or `failed` (with a reason). Marc wrote it.

So the recipe goes, and the service talks to Sowel directly:

```
Alexa <--Matter, UDP 5540--> sowel-matter --HTTP + WebSocket, assistant token--> Sowel --> equipment orders
```

## What changes

| | Spec 001 | Spec 002 |
| --- | --- | --- |
| Link to Sowel | Mosquitto + recipe `matter` | Sowel's REST API and `/ws`, with an API token |
| Equipment rules (order values, gate) | recipe | Sowel's intents layer |
| Install | compose snippet | catalog entry of spec 238; compose snippet kept for manual installs |
| Web page | port 8083 on the LAN, no password | reached through Sowel's proxy, admin session only (spec 238 FR11) |
| Firewall | UDP 5540, UDP 5353, TCP 8083 | UDP 5540, UDP 5353 |

Unchanged: the Matter side (endpoints, Toggle handling on the Matter side, pairing closed by default and opened for
10 min by a button, stable endpoint ids derived from the equipment id, voice names, the data volume, `backup: false`).

## Requirements

**FR1 — Intents only.** Every Matter command becomes one `POST /api/v1/equipments/:id/intent` with body
`{ intent, value? }`: On → `turn_on`, Off → `turn_off`, Toggle → `toggle` (the core reads its own state and sends the
explicit opposite), covering → `open`, `close`, `stop`, and `set_position` with `value` 0..100 (100 = open). The body
carries nothing else: the service never sends an order alias or value and never decides about a gate. Answers: `200
{ result: "sent", orders }` and `{ result: "noop" }` answer Matter with success; `{ result: "refused", reason }`,
`{ result: "failed", reason, orders }`, any HTTP error (400, 403 `token_scope`, 404, 5xx) and a timeout answer with a
failure. The reason goes to the log and, for a refusal of the token, to the page.

**FR2 — No late order.** One HTTP request per command, 5 s timeout, no retry, no queue. Sowel unreachable, token
refused or equipment unreachable: immediate failure, nothing sent.

**FR3 — Equipments and state from Sowel.** At start and on each WebSocket (re)connection: open `/ws` with
`Authorization: Bearer <token>`, send `{"type":"subscribe","topics":["equipments"]}`, then `GET /api/v1/equipments`
and `GET /api/v1/zones` (zone names). Follow `equipment.data.changed` and `equipment.status.changed` in place and
read the lists again on `equipment.created` and `equipment.updated`; `equipment.removed` drops the equipment.
Reconnect with a backoff (0.5 s doubling to 30 s; 10 s when the token was refused).
- **Kind** from the Sowel `type`: `light_onoff`, `light_dimmable`, `light_color` → light; `switch` → plug; `shutter`,
  `awning` → cover; `gate` → gate. Any other type is not offered.
- **Capable** only when the equipment's `intents` (what Sowel accepts now) hold what the kind needs: light and plug,
  `turn_on` and `turn_off`; cover, `open` and `close` (position-aware if `set_position`); gate, `open` or `close`
  (a gate without `open` is "open refused": confirmation is required in Sowel, closing still works). The service
  copies no eligibility rule: Sowel decides, and says so again when it changes. An equipment whose intents become
  empty stays known and unreachable, so its endpoint keeps its id (spec 001 FR7).
- **State** from the equipment's data bindings as Sowel reports them: `light_state` (or alias `state`) → on;
  `shutter_position` → 0..100, 100 = open; `gate_state` → `open`/`closed`/unknown. Reachable = capable, Sowel
  connected, equipment status not `offline`.
- A state change updates the Matter attributes and never sends a command. Sowel unreachable or token refused: every
  endpoint unreachable, and the page says which.

**FR4 — Token.** `SOWEL_URL` and `SOWEL_TOKEN` from the environment (the catalog fills them). The token is never
logged and never on the page. The service works with an assistant-scoped token (`swa_…`, PR mchacher/sowel#1477: it
reads the equipments, the zones and the `equipments` WebSocket topic, and sends intents, nothing else) and with a
normal `swl_` token; the assistant token is the one to use.

**FR5 — Exposure stays on the service page for now**, in `config.json` as today. To let Sowel show it later, the
page's WebSocket messages for reading and changing it are small, stable and documented in the README.

**FR6 — Page behind Sowel's proxy** (spec 238 FR11, as shipped in Sowel 1.100 and PR #1459): the page is served at
`/services/<instance id>/ui/` behind an admin session. The proxy forwards **GET only** over HTTP, passes the path as
the browser asked it (no prefix stripped), and adds the interface token (`ui.tokenSecret`) **only to the WebSocket**,
as `?token=`. So:
- HTTP serves the static page (any GET path ending in `/`) and nothing else; relative URLs only, any base path.
- Every read of state and codes and every write (expose, voice name, open or close pairing, reset) goes through one
  WebSocket at `<base>/ws` (any path ending in `/ws`), refused without `?token=` equal to `UI_TOKEN`
  (constant-time comparison). `UI_TOKEN` is required: the service exits at start when it is missing, under 24 characters
  or a placeholder of the examples (`openssl rand -hex 32`). The page answers `Referrer-Policy: no-referrer`. The pairing codes are only ever sent on it, only while pairing is open.
- Kept from spec 001: the Host check (DNS rebinding) and pairing closed by default, opened 10 min by the button. Added:
  a browser's Origin on the socket must be this host; Sowel's proxy sends none.
- The page listens on all interfaces (Sowel in a bridge network reaches a host-network service through the gateway);
  the token, not the bind address, protects it, and the firewall keeps TCP 8083 closed to the LAN.

**FR7 — Catalog entry** `catalog/sowel-matter.json`, in the format of Sowel's `services/registry.json`:
`network: "host"`, `user: "1000:1000"`, volume `data` at `/app/data`, `backup: false`, `sowelApi: true`,
`secrets: [{ key: "ui" }]`, `ui: { port: 8083, path: "/", websocket: true, tokenSecret: "ui" }`, health `tcp` 8083, env
`SOWEL_URL={{sowel.url}}`, `UI_TOKEN={{secrets.ui}}`, `SOWEL_TOKEN` (the coming `{{sowel.token}}`: the catalog install waits for it, compose until then), image
`ghcr.io/adn-dev-adrien/sowel-matter` by digest (so it needs a tag first: owner's decision), `sowelVersion` a `>=` placeholder
(`>=1.101.0`) to set to the first release with intents and `sowelApi`. The file carries no `_todo` key (Sowel's validator
rejects it); the open points (digest, `owner`, `version`) are in the README.

**FR7b — Matter-layer translations.** A gate takes only `open` and `close` from Sowel. Go-to-position 0 (fully open) is
`open`, 10000 (fully closed) is `close`; anything between and Stop fail as a Matter command, no request sent. On/off is read
like Sowel's Toggle: any `light_state` reading on means on; no reading at all is unknown. The Sowel socket is pinged every
30 s (dropped after 10 s of silence); a 401 on an order drops the socket, a 403 refuses the token only on `token_scope`.

**FR8 — The recipe is retired.** `sowel-recipe-matter` is archived with a README that points here; no release.

## Dropped from 001 and 002-draft

MQTT (`mqtt` dependency, `MQTT_*` variables, the `sowel-matter/#` topics, the retained list and state), the recipe, the
joint test that ran it, the HTTP JSON API of the page (`/api/state`, `/api/equipments/:id`, `/api/pairing/*`), the
Origin-and-content-type check on HTTP writes (there are no HTTP writes).

## Asked of the core

1. **Intents** (#1430): shipped. `intents` on each equipment of `GET /api/v1/equipments` is what lets the service map
   kinds without copying eligibility rules.
2. **Host-network services** (PR mchacher/sowel#1459): the proxy reaches a host-network container, and `{{sowel.url}}`
   gives the service Sowel's URL. `{{sowel.token}}` was left out of that PR on purpose: it comes with the assistant
   token, which can be given to a service without handing it an administrator's rights.
3. **Assistant token** (PR mchacher/sowel#1477): `swa_…`, limited to the three reads and the intent route. Until it is
   merged and the catalog can create one, the owner creates it by hand and sets `SOWEL_TOKEN`.

## Not covered

Moving the exposure switches into Sowel's UI (prepared by FR5, later), dimming, colour, thermostats, sensors, locks,
Thread, Matter devices driven from Sowel (Marc's later plugin idea).

## Risks

- The client code stays behind one interface (`Link`), and the tests use a fake Sowel, so a contract change touches one
  file. The fake is written from Sowel's code, not from a running Sowel: the first real check is the Echo test.
- Until PR #1477 is merged, the service may hold a `swl_` token with more rights than it needs.
- The catalog entry needs PR #1459 merged, `{{sowel.token}}`, and a released image; until then the compose snippet is
  the install path.
- Awning direction: the service trusts Sowel's `open` = position 100; it does not correct for a motor wired the other way.

## Plan

1. Replace `src/link.ts` (MQTT) by a Sowel API client with the same interface: REST list, `/ws` events, intents.
2. Page: base path, everything sensitive over one WebSocket checked against `UI_TOKEN`.
3. Tests: same cases as spec 001 with a fake Sowel (HTTP + WS) in place of the broker and the recipe; `joint.test.ts`
   goes with the recipe. Gate cases become "the service relays `refused`".
4. README, compose example, catalog entry draft. Archive the recipe repo (owner).
5. Before any release: a real Echo, with the owner's go.
