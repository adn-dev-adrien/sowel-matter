# Spec 001: Matter bridge as a service beside Sowel

Approved by the owner on 2026-12-21.

Replaces the in-core bridge of mchacher/sowel#1409.

## Context

#1409 put the Matter bridge inside Sowel's process. It made every install carry matter.js (145 MB) and forced
Sowel's container onto the host network, because Matter discovery is multicast. The other protocols do not work
that way: Zigbee2MQTT is its own container on the host network, with its own data and web page, and only talks to
Mosquitto. Sowel holds a small package that talks to the same broker.

Matter follows the same pattern:

| Role                    | Zigbee                       | Matter                                 |
| ----------------------- | ---------------------------- | -------------------------------------- |
| Broker                  | Mosquitto                    | the same Mosquitto                     |
| Service (own container) | `koenkk/zigbee2mqtt`, host network, own volume, own page | `sowel-matter`, host network, own volume, own page |
| Package inside Sowel    | plugin `zigbee2mqtt`         | recipe `matter` (`sowel-recipe-matter`) |

The package is a **recipe**, not a plugin: a plugin only owns devices and cannot order another equipment (Sowel
spec 111), a recipe can. **Sowel's core does not change**, and Sowel stays on its bridge network.

```
Alexa <--Matter, UDP 5540--> sowel-matter <--MQTT--> Mosquitto <--MQTT--> recipe "matter" in Sowel --> executeOrder
```

## Scope

On/off lights, plugs and relays, shutters, awnings, gates; local or Solite equipments alike. Not covered: dimming,
colour, thermostats, sensors, locks, Thread, Bluetooth pairing, several Sowel instances per service.

## MQTT contract

Base topic `sowel-matter`. Everything Sowel publishes is retained, commands never are.

| Topic                            | From    | Retained | Payload |
| -------------------------------- | ------- | -------- | ------- |
| `sowel-matter/sowel/state`       | recipe  | yes, last will | `online` / `offline` |
| `sowel-matter/equipments`        | recipe  | yes      | `[{ id, name, zone, kind: "light"\|"plug"\|"cover"\|"gate", position: boolean, openRefused: boolean }]` |
| `sowel-matter/<id>`              | recipe  | yes      | `{ reachable, on?, position?, gate? }` (`null` when unknown) |
| `sowel-matter/<id>/set`          | service | **no**   | `{ tx, sentAt, command: "on"\|"off"\|"open"\|"close"\|"stop"\|"position", position? }` |
| `sowel-matter/<id>/response`     | recipe  | no       | `{ tx, success, error? }` |
| `sowel-matter/service/state`     | service | yes, last will | `online` / `offline` |

Pairing codes never go on the broker.

## Requirements

**FR1 — Explicit orders only.** No message carries a toggle. Matter Toggle is turned into `on` or `off` by the
service from the state Matter shows, which a confirmed order updates at once (unknown counts as off). The recipe turns
a command into the value the Sowel UI sends for the same intent. Two `on` in a row leave the light on.

**FR2 — Sowel decides, the service translates.** The recipe holds every rule about equipments: eligibility, order
values, the gate. The service holds the Matter side: endpoints, pairing, what is exposed and under which name.

**FR3 — No late or repeated order.** A command is sent at QoS 0, not queued while the broker is down, and ignored by
the recipe when it arrives with the retained flag or more than 5 s after `sentAt` (epoch ms). The service waits 5 s for the response, then answers Matter with a
failure. Broker down, recipe offline or equipment unreachable: immediate failure, nothing published.

**FR4 — Gate.** The recipe sends an impulse only when the gate state says it moves the gate the requested way. Already
there: success, no impulse. Unknown state, stop or a percentage: refused. Open is refused while the equipment has
`requireConfirmation`; closing still works. After an impulse from any source, no impulse from Matter for 60 s:
the delay starts before the impulse is sent, holds when it fails (it may have left) and survives a restart. A state
sensor that is offline makes the state unknown.

**FR5 — State.** Sowel changes update the Matter attributes and never produce a command. On (re)connection the
retained messages give the real state. Recipe offline or broker down: every endpoint is unreachable.

**FR6 — Exposure.** Nothing is exposed by default. The page lists what the recipe publishes; each line has a switch and
an optional voice name (32 UTF-8 bytes at most, default: the Sowel name). Two exposed equipments cannot have the same
effective name, ignoring case and accents.

**FR7 — Stable identity.** The endpoint id derives from the equipment id. Restart, rename or hide-then-expose creates
no duplicate in Alexa. An equipment gone from Sowel leaves the bridge; its settings are kept.

**FR8 — Data.** One volume, `/app/data`: `config.json` (exposure) and the pairing storage (directory 0700, codes 0600).
Out of git and of the image. Random passcode and discriminator. Sowel's backups do not contain it: a restored copy
must be paired again.

**FR9 — Web page** on port 8083 (`PORT`), no password, like Zigbee2MQTT's default. It shows the broker, Sowel and
pairing state, the equipment list, and a reset behind a confirmation. French and English, following the browser.
Without a password the page must still not be drivable by another web site open on the same computer: writes are
accepted only as `application/json` with an `Origin` equal to the page's own host.

**FR9b — Pairing on demand.** Pairing is closed by default, including on a new install and after a restart. A button on
the page opens it for 10 minutes, with a countdown and a "Close" button, and only then are the QR and the manual code
shown and served by the API. It closes by itself after 10 minutes or as soon as an assistant is paired. While it is
closed the bridge is not announced as pairable and refuses any pairing attempt, right code or not. The same button adds
a second assistant to a bridge already paired.

**FR10 — One recipe instance.** A second instance is refused: it would send each order twice.

**FR11 — Configuration** by environment, like the other containers: `MQTT_URL` (default `mqtt://localhost:1883`),
`MQTT_USERNAME`, `MQTT_PASSWORD`, `PORT`, `MATTER_PORT` (default 5540, the only one Alexa finds).

## Deployment

```yaml
  sowel-matter:
    image: ghcr.io/<owner>/sowel-matter:0.1.0
    container_name: sowel-matter
    restart: unless-stopped
    network_mode: host      # multicast discovery; page on 8083
    volumes: ["./sowel-matter/data:/app/data"]
```

Network, local only, never from the Internet or the guest Wi-Fi: UDP 5540 (Matter), UDP 5353 (mDNS), TCP 8083 (page).

The entry fits Sowel's managed services catalog (mchacher/sowel#1429): requires `mqtt-broker`, host network, web
interface, `backup: false`.

## Risks

- **A broker without password** lets anything on the network publish a command, as it already can on
  `zigbee2mqtt/.../set`. FR4 still applies, so a gate that asks for confirmation cannot be opened this way.
- **A page without password**: anyone on the local network can expose an equipment, open pairing or reset it. The
  host firewall is the protection.
- The recipe form has no password field type: a broker password would be readable there by a Sowel admin.
- Alexa keeps the name learnt at pairing: a later rename is done in the Alexa app.

## Plan

Two repositories. Code taken from #1409 with its tests: Matter behaviors, endpoints, pairing codes and runtime go to
the service; order values and the gate policy go to the recipe. The API routes, migration and Sowel screens are dropped.

1. `sowel-recipe-matter`: publish list and states, take commands, gate policy.
2. `sowel-matter`: MQTT link, Matter node, exposure store, page, Dockerfile, image built in CI (amd64, arm64).
3. End-to-end test: both sides against a real in-process broker, with a fake equipment manager.
4. README in each repo: install, pairing in the Alexa app, renaming, troubleshooting.

## Tests

| Where   | Case | Expected |
| ------- | ---- | -------- |
| service | On twice, Toggle while on, Toggle while unknown | `on`,`on` / `off` / `on` |
| service | Broker down, no response in 5 s, `success: false` | Matter failure; nothing sent on reconnection |
| service | State message received | attribute updated, zero command |
| service | Recipe offline, then online | endpoints unreachable, then real state |
| service | Restart, rename, hide then expose | same endpoint numbers |
| service | Name too long, duplicate by accent or case | refused with the reason |
| service | Pairing closed: API, network announcement, attempt with the right code | no code served, not announced, refused |
| service | Pairing opened, then 10 min / paired / restart / closed by hand | closed again each time |
| service | Write from another origin, or not JSON; logs | refused; no code in the logs |
| recipe  | on/off/open/close/stop/position, local and Solite | the UI's values, never `TOGGLE` |
| recipe  | Retained `set`, malformed payload, unknown or ineligible id | ignored or refused, zero order |
| recipe  | Gate: closed, open, unknown, confirmation, 60 s lock, impulse from the tile | FR4 |
| recipe  | Second instance | refused |
| both    | Command to order to state, over a real broker | response matched by `tx`, attribute follows |

Manual, on the real installation and only with the owner's go: pairing with an Echo, the lamp on and off by voice.
