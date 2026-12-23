# sowel-matter

A small container that exposes [Sowel](https://github.com/mchacher/sowel) equipments (lights, plugs, shutters, awnings, gates) to Amazon Alexa as a local **Matter bridge**. No cloud, no account: Alexa talks to it over your network.

It is a **managed service** of Sowel: its own container on the host network, its own data volume, its own page, shown inside Sowel. It talks to Sowel only through Sowel's API: it reads the equipments and sends **intents** ("turn on", "open"), and Sowel chooses the order and applies its own safety rules (never a `TOGGLE`, a gate only according to its known state, 60 s between gate impulses, confirmation respected).

```
Alexa <--Matter, UDP 5540--> sowel-matter --HTTP + WebSocket, token--> Sowel --> equipment orders
```

- The **service** (this repo) holds the Matter side: endpoints, pairing, what is exposed and under which voice name.
- **Sowel** holds every rule about equipments: which ones can be asked what, the order values, the gate safeguards. The service copies none of them: it offers an equipment when Sowel lists the intents the Matter device needs (light and plug: `turn_on`, `turn_off`; shutter: `open`, `close`; gate: `open` or `close`).

Not covered: dimming, colour, thermostats, sensors, locks, Thread, Bluetooth pairing, several Sowel instances per service. The requirements are in [`specs/001-matter-service/spec.md`](specs/001-matter-service/spec.md) (the Matter side) and [`specs/002-sowel-api/spec.md`](specs/002-sowel-api/spec.md) (the link to Sowel).

## Install

**From Sowel's catalog: not yet.** The catalog install waits for `{{sowel.token}}`, which Sowel does not give a service yet (it comes with the assistant token, PR mchacher/sowel#1477). Until then, install by Docker Compose, below. The draft entry is [`catalog/sowel-matter.json`](catalog/sowel-matter.json): it has no `SOWEL_TOKEN` yet and its digest is a placeholder. Its `sowelVersion` (`>=1.101.0`) is a placeholder too: set it to the first Sowel release that ships intents and `sowelApi` services. Once published: Administration, Services, Sowel Matter, Install; Sowel gives the service its address and the page's secret and shows the page under the service. Open points for the owner and Marc: the image digest, `owner` (`adn-dev-adrien` is not an official owner for Sowel's validator today), and `version`/`upstreamVersion` (set by the release process).

**By hand with Docker Compose** (see [`docker-compose.example.yml`](docker-compose.example.yml)):

1. In Sowel, create an **assistant** API token (`swa_...`: it reads the equipments and sends intents, nothing else). A normal `swl_` token also works but holds more rights than the service needs.
2. Add the service:

   ```yaml
   sowel-matter:
     image: ghcr.io/adn-dev-adrien/sowel-matter:0.2.0
     container_name: sowel-matter
     restart: unless-stopped
     network_mode: host
     environment:
       SOWEL_URL: http://localhost:3000
       SOWEL_TOKEN: swa_...
       UI_TOKEN: <output of: openssl rand -hex 32>
     volumes:
       - ./sowel-matter/data:/app/data
   ```

   Create the data folder with `mkdir -p sowel-matter/data && chown 1000:1000 sowel-matter/data` (the container runs as the unprivileged `node` user).

3. Open the page (inside Sowel, or `http://<host>:8083/?token=<UI_TOKEN>` from the host itself), switch on the equipments Alexa may see, then pair.

| Variable | Default | |
| --- | --- | --- |
| `SOWEL_URL` | required | Sowel's address, as this container reaches it |
| `SOWEL_TOKEN` | required | the API token; never logged, never on the page |
| `UI_TOKEN` | required | the secret the page's socket requires (`?token=`), 24 characters or more: generate it with `openssl rand -hex 32`. The service **refuses to start** (log line, exit 1) when it is missing, shorter, or still a placeholder from an example |
| `PORT` | `8083` | the web page |
| `MATTER_PORT` | `5540` | Matter; Alexa only looks for 5540 |
| `ALLOWED_HOSTS` | none | extra host names the page may be reached by (comma separated) |

The page also answers to an IP address, `localhost`, a single-label name (`homeserver`) and names ending in `.local`, `.lan` or `.home.arpa`. Any other `Host` is refused (DNS rebinding protection).

## Network

| Port | Protocol | Open to |
| --- | --- | --- |
| 5540 | UDP | the local network only (Matter) |
| 5353 | UDP | the local network only (mDNS discovery) |
| 8083 | TCP | **nobody on the LAN**: Sowel's proxy and the host reach it, not the network |

Never open anything to the Internet or to a guest Wi-Fi. The page listens on every address so that Sowel in a Docker bridge network can reach it through the gateway, which is why the firewall must keep 8083 closed to the LAN. What protects it as well is `UI_TOKEN`: Sowel's proxy adds it to the page's WebSocket (`?token=`), and the socket is refused without it. A host firewall that drops incoming traffic by default (UFW, firewalld) needs a rule letting the Docker bridge reach 8083.

## The page's socket

HTTP serves only the static page (any `GET` path ending in `/`). Everything else goes over **one WebSocket**, `<page URL>ws` (so `.../services/<id>/ui/ws` behind Sowel's proxy, which passes the path through as asked). Messages are JSON, 4 KB at most. Sowel may use the same socket later to show the exposure settings in its own screens.

From the service, on connection and again whenever something changes (about once a second at most):

```json
{ "type": "state", "state": {
  "sowel": true, "refused": false, "listed": true, "paired": false, "error": "optional, the bridge could not start",
  "pairing": { "open": false },
  "equipments": [ { "id": "...", "name": "Lampe", "zone": "Salon", "kind": "light",
                    "openRefused": false, "exposed": true, "voiceName": null,
                    "effectiveName": "Lampe", "reachable": true,
                    "conflictWith": { "name": "...", "zone": "..." } } ] } }
```

`kind` is `light`, `plug`, `cover` or `gate`. While pairing is open, `pairing` is `{ "open": true, "secondsLeft": 540, "manualCode": "...", "qrSvg": "<svg ...>" }`: the codes exist on this socket only, only then.

To the service:

| Message | Effect |
| --- | --- |
| `{ "type": "setEquipment", "id": "<Sowel equipment id>", "exposed": true, "voiceName": "Salon" }` | expose or hide an equipment, with an optional voice name (`null` for none) |
| `{ "type": "pairing", "action": "open" }` | open pairing for 10 minutes (`"close"` closes it, `"reset"` erases the pairing) |

Any message may carry a `reqId` (string or number). The service answers `{ "type": "result", "reqId": ..., "ok": true }` or `{ "type": "result", "reqId": ..., "ok": false, "error": "<code>", "message": "..." }`, then pushes the new state to every open page. Error codes: `invalid`, `unknown_equipment`, `name_too_long`, `name_taken` (with `name` and `with: { name, zone }`), `internal`.

## Good to know

- **On/off state.** A light is read like Sowel's own Toggle does: on when any of its `light_state` readings is on, so a multi-channel light agrees in Matter and in Sowel. A light with no state reading can only be turned on by Toggle (Sowel treats unknown as off).
- **Gates.** Sowel's gate takes only open and close. A go-to-position from Alexa at fully open or fully closed becomes that order; any position in between, and Stop, are refused as a Matter failure without any request to Sowel.
- **Sowel socket.** The service pings Sowel every 30 s and reconnects when nothing comes back within 10 s. A 401 on an order drops the socket so the reconnect re-checks the token; a 403 counts as a refused token only when Sowel says `token_scope`.
- **Known limits (documented, not fixed).** A failed `subscribe` is not retried on its own (the reconnect resubscribes); zone names are read with the list, so a zone rename shows after the next list reload.

## Pairing in the Alexa app

Pairing is **closed by default**: after the first start, after a restart and after a reset, the bridge is not announced and refuses every attempt, whatever code is tried.

1. On the page, press **Allow pairing (10 min)**. The QR code and the manual code appear, and only then.
2. In the Alexa app: Devices, +, Add device, Matter. Scan the QR code (or type the manual code) and accept the "uncertified device" warning.
3. The window closes by itself as soon as an assistant is paired, after 10 minutes, or with the **Close** button.

An assistant that is already paired can also open its own pairing window ("share" in its app): the page does not show that one.

The same button adds a second assistant to a bridge that is already paired. **Reset** erases the pairing: Alexa loses the bridge's equipments and the bridge needs a new code. The exposure settings are kept.

## Voice names

Each exposed equipment answers to its Sowel name, or to the optional **voice name** typed on the page (32 bytes at most, an accented letter counts twice). Two exposed equipments cannot share a name, ignoring case and accents. If a rename in Sowel creates a clash, both keep working and the page flags both lines.

Alexa keeps the name it learnt at pairing: to rename later, rename the device in the Alexa app.

## Troubleshooting

- **Alexa does not find the bridge.** Check that pairing is open on the page, that the container uses `network_mode: host`, and that UDP 5353 and 5540 are open between the phone and the host. The phone and the host must be on the same network segment: mDNS does not cross VLANs or most guest networks.
- **Several network interfaces or IPv6 link-local only.** The bridge listens on every interface, and Alexa may pick an IPv6 link-local address. If pairing starts and then fails, disable IPv6 on the host's interface or make sure the Echo and the host share one segment.
- **"Sowel offline" on the page.** Check that Sowel is running and that `SOWEL_URL` is the address this container reaches it by (the container is on the host network: `localhost` and Sowel's published port usually work). Alexa shows the equipments "not responding" meanwhile, and the service reconnects by itself.
- **"Token refused" on the page.** Sowel answered 401 or 403: the token was deleted, expired, or is not one the service can use. Create a new assistant token and set `SOWEL_TOKEN`.
- **An equipment is missing from the list.** Sowel does not offer it the intents its Matter device needs (disabled, no order wired, a gate with no sensor). Look at it in Sowel; the service does not guess.
- **An equipment stays "not responding".** Sowel reports it offline, or has stopped listing intents for it: look at it in Sowel. Its endpoint keeps its id.
- **An order fails at once.** By design: nothing is sent while Sowel is unreachable, the token is refused or the equipment is unreachable, and a request is never retried or queued, so an order never fires late. The reason is in the container's log. One exception, inside Sowel: if the integration behind a device is disconnected, Sowel keeps the order and may replay it for up to 5 minutes after reconnection.
- **The gate does not open by voice.** Sowel refuses to open while the gate asks for confirmation (and `refused` while its state is unknown, or for 60 s after an impulse); closing works. The page says so on the gate's line.
- **The page says the bridge could not start.** The page gives the reason. Usually UDP 5540 is in use on the host, or the data folder is not writable by user 1000.

## Backup

Everything lives in the `/app/data` volume: `config.json` (exposure and voice names) and `matter/` (pairing storage, mode 0700, codes 0600). It is **not** part of Sowel's backups. A copy restored on another machine must be paired again; keep it out of git and out of images.

## Development

```
npm ci
npm run typecheck && npm test && npm run build
```

Node 24, TypeScript, [matter.js](https://github.com/project-chip/matter.js) pinned at 0.18.2. The tests run a real matter.js bridge and controller against a fake Sowel (HTTP and WebSocket, in process), on `127.0.0.1` ephemeral ports; locally, mDNS is restricted to the loopback interface so nothing is announced on your network. The page's script is exercised with jsdom.

## License

AGPL-3.0, see [LICENSE](LICENSE).
