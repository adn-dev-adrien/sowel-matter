# sowel-matter

A small container that exposes [Sowel](https://github.com/mchacher/sowel) equipments (lights, plugs, shutters, awnings, gates) to Amazon Alexa as a local **Matter bridge**. No cloud, no account: Alexa talks to it over your network.

It follows the same pattern as Zigbee2MQTT: its own container on the host network, its own data volume, its own web page. It knows Sowel only through **Mosquitto**.

```
Alexa <--Matter, UDP 5540--> sowel-matter <--MQTT--> Mosquitto <--MQTT--> recipe "matter" in Sowel --> equipment orders
```

- The **service** (this repo) holds the Matter side: endpoints, pairing, what is exposed and under which voice name.
- The **recipe** [`adn-dev-adrien/sowel-recipe-matter`](https://github.com/adn-dev-adrien/sowel-recipe-matter), installed inside Sowel, holds every rule about equipments: which ones are eligible, the order values, the gate safeguards. Install it first.

Not covered: dimming, colour, thermostats, sensors, locks, Thread, Bluetooth pairing, several Sowel instances per service. The MQTT contract and the requirements are in [`specs/001-matter-service/spec.md`](specs/001-matter-service/spec.md).

## Install

1. Install and enable the **Matter recipe** in Sowel. It publishes the equipments on Mosquitto.
2. Add the service next to Mosquitto (see [`docker-compose.example.yml`](docker-compose.example.yml)):

   ```yaml
   sowel-matter:
     image: ghcr.io/adn-dev-adrien/sowel-matter:0.1.0
     container_name: sowel-matter
     restart: unless-stopped
     network_mode: host
     environment:
       MQTT_URL: mqtt://localhost:1883
     volumes:
       - ./sowel-matter/data:/app/data
   ```

   Create the data folder with `mkdir -p sowel-matter/data && chown 1000:1000 sowel-matter/data` (the container runs as the unprivileged `node` user).

3. Open `http://<host>:8083`, switch on the equipments Alexa may see, then pair.

| Variable | Default | |
| --- | --- | --- |
| `MQTT_URL` | `mqtt://localhost:1883` | the broker |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | none | broker credentials, never logged |
| `PORT` | `8083` | the web page |
| `MATTER_PORT` | `5540` | Matter; Alexa only looks for 5540 |
| `ALLOWED_HOSTS` | none | extra host names the page may be reached by (comma separated) |

The page also answers to an IP address, `localhost`, a single-label name (`homeserver`) and names ending in `.local`, `.lan` or `.home.arpa`. Any other `Host` is refused (DNS rebinding protection).

## Network

Open these **from the local network only**: never from the Internet, never from a guest Wi-Fi.

| Port | Protocol | Use |
| --- | --- | --- |
| 5540 | UDP | Matter |
| 5353 | UDP | mDNS discovery |
| 8083 | TCP | the web page |

**The page has no password**, like Zigbee2MQTT's. Anyone who can reach it can expose an equipment, open pairing or reset the bridge. The firewall is the protection: do not expose port 8083. (Writes are still refused when they come from another web site open on the same computer.)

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
- **"Mosquitto unreachable" on the page.** Check `MQTT_URL` and the credentials; the page flags the broker and keeps the equipments "not responding" in Alexa meanwhile.
- **"Sowel offline" on the page.** The recipe is not running: check that Sowel is up and the recipe is enabled. A second recipe instance is refused.
- **An equipment stays "not responding".** The recipe reports it unreachable: look at it in Sowel.
- **An order fails at once.** By design: nothing is sent while the broker or the recipe is down or the equipment is unreachable, so an order never fires late. One exception, inside Sowel: if the integration behind a device is disconnected, Sowel keeps the order and may replay it for up to 5 minutes after reconnection.
- **The gate does not open by voice.** The recipe refuses to open while the gate asks for confirmation in Sowel; closing works. The page says so on the gate's line.
- **The page says the bridge could not start.** The page gives the reason. Usually UDP 5540 is in use on the host, or the data folder is not writable by user 1000.

## Backup

Everything lives in the `/app/data` volume: `config.json` (exposure and voice names) and `matter/` (pairing storage, mode 0700, codes 0600). It is **not** part of Sowel's backups. A copy restored on another machine must be paired again; keep it out of git and out of images.

## Development

```
npm ci
npm run typecheck && npm test && npm run build
```

Node 24, TypeScript, [matter.js](https://github.com/project-chip/matter.js) pinned at 0.18.2. The tests run a real matter.js bridge and controller against an in-process MQTT broker (`aedes`) and a fake recipe, on `127.0.0.1` ephemeral ports; locally, mDNS is restricted to the loopback interface so nothing is announced on your network. The page's script is exercised with jsdom.

## License

AGPL-3.0, see [LICENSE](LICENSE).
