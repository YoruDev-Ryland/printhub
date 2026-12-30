# Printhub

A self-hosted dashboard for 3D printers from different brands, shared between a few friends. One place to see every printer's status, watch the cameras, queue prints and control who may do what, with per-printer roles (viewer, operator, owner) checked on the server.

Printhub runs as one Docker container plus a camera relay. It is meant for a private network such as a Tailscale tailnet, and can also be served on a public HTTPS hostname behind a reverse proxy.

## Features

- **Accounts**: invite links (no public sign-up), site admins, per-printer roles, and an audit log of who did what.
- **Dashboard**: every printer live, and a page per printer with temperatures, filament slots, controls (pause, resume, cancel, temperatures, fans, light, speed) and the camera.
- **Printers**: Klipper / Moonraker (for example a Creator 5 Pro with OpenCreator, or a Snapmaker U1) and Bambu Lab H2C and P2S over the local network.
- **Klipper extras**: a console with the printer's own log and a prompt for G-code, its macros as buttons, leaving a single part out of a running print, extra temperature sensors, and a spool count per toolhead that goes down as the printer prints.
- **The agent**: a small service on a PC next to the printers (Windows, Linux, macOS) that runs printers at other sites and dials out to the hub.
- **Printing**: upload sliced files, check them against the printer (model, toolheads, nozzle, filament), map filaments to slots, confirm the bed is clear, and start the print.
- **Queue**: line prints up for a busy printer or for any compatible printer, with owner approval for operators' prints. Queued prints start when the printer is free and its bed is confirmed clear.
- **Notifications**: ntfy on your phone or desktop, and Discord posts per printer, for finished and failed prints, pauses and errors, beds to clear, approval requests and maintenance.
- **History, stats and filament cost**: every print, including prints started at the printer, with who printed it, how it ended, the filament used and what it cost.
- **Timelapses**: a picture every few seconds, made into a smooth video when the print ends.
- **Maintenance reminders**: tasks per printer counted in print hours, prints or days.
- **Simulated printers** to try it without hardware.

The Moonraker and Bambu drivers, printing and the queue have so far only been tested against simulated printers.

## Quick start

```sh
git clone https://github.com/YoruDev-Ryland/printhub.git && cd printhub
cp .env.example .env
openssl rand -base64 32          # paste the result into PRINTHUB_SECRET_KEY in .env
docker compose pull && docker compose up -d
```

In `.env`, also set `PRINTHUB_IMAGE_OWNER=yorudev-ryland`, and `PUID` / `PGID` to your own user (`id -u` / `id -g`) so you can read and back up the data folder without `sudo`. To build the image yourself instead, skip the pull and run `docker compose -f compose.yaml -f compose.build.yaml up -d --build`.

Open `http://localhost:8080/`. The first visit asks for the admin username and password; that account is the site admin. Invite other people with single-use links from the **People** page. Set `PRINTHUB_SIMULATORS=true` before the first start to get three simulated printers.

**Back up `PRINTHUB_SECRET_KEY`** (a password manager is a good place). It encrypts stored printer secrets such as Bambu access codes. Without it, the data cannot be used and Printhub refuses to start.

## Configuration

All settings are environment variables, read from `.env`:

| Variable | Default | Meaning |
|---|---|---|
| `PRINTHUB_SECRET_KEY` | required | 32 random bytes, base64. Encrypts printer secrets. |
| `PRINTHUB_IMAGE_OWNER` / `PRINTHUB_TAG` | `OWNER` / `main` | The image to pull, `ghcr.io/<owner>/printhub:<tag>`. Pin a release tag to stop following `main`. |
| `PRINTHUB_HOST_BIND` / `PRINTHUB_HOST_PORT` | `127.0.0.1` / `8080` | Where Docker publishes Printhub on the host. Never `0.0.0.0` on a host reachable from the internet. |
| `PUID` / `PGID` | `10001` / `10001` | The user and group Printhub runs as. The data directory is given to them at every start. Root (`0`) is refused. |
| `PRINTHUB_PUBLIC_URL` | unset | The address people open Printhub at. Used for links in notifications. |
| `PRINTHUB_SECURE_COOKIES` | `auto` | `auto` marks the sign-in cookie `Secure` when the request came over HTTPS (directly or through a trusted proxy). `true` / `false` force it. |
| `PRINTHUB_TRUSTED_PROXIES` | unset | Reverse proxies whose `X-Forwarded-*` headers are believed: IP addresses or CIDR ranges, comma-separated. Unset trusts nobody. |
| `PRINTHUB_SIMULATORS` | `false` | Seed three simulated printers on the first run. |
| `PRINTHUB_MAX_UPLOAD_MB` | `1024` | Largest sliced file a user can upload, in MB. |
| `PRINTHUB_GO2RTC_URL` | set by `compose.yaml` | The camera relay's API, for printers the hub drives itself. |
| `PRINTHUB_FFMPEG` | `ffmpeg` | The ffmpeg program for timelapse videos (included in the image). |
| `PRINTHUB_AGENT_UPDATES` | Printhub's latest GitHub release | Where the hub looks for signed agent releases (a folder URL ending in `/` that holds `agent-manifest.json`), or `off`. |
| `PRINTHUB_CAMERA_KEEP_FRESH` | `on` | Fetch a frame from every online camera once a minute while its printer prints (every five minutes otherwise), so pages show a recent picture at once. `off` fetches frames only when someone looks. |
| `PRINTHUB_DATA_DIR` | `/data` | Database, uploaded files, timelapses and backups. |

## Reaching Printhub over Tailscale

Keep `PRINTHUB_HOST_BIND=127.0.0.1` and let Tailscale publish the port. That survives reboots whatever order Docker and Tailscale start in:

```sh
sudo tailscale serve --bg 8080
```

This serves `https://<host>.<tailnet>.ts.net` (HTTPS certificates must be enabled for the tailnet). Printhub sees plain HTTP from Tailscale, so set `PRINTHUB_SECURE_COOKIES=true` if everyone uses that HTTPS address, and set `PRINTHUB_PUBLIC_URL` to it. Without tailnet certificates, `sudo tailscale serve --bg --http=8080 http://127.0.0.1:8080` serves plain HTTP on port 8080 instead.

Binding `PRINTHUB_HOST_BIND` to the host's Tailscale IP also works, but after a reboot Docker can start before Tailscale has its address, and Printhub then stays down. Setting `net.ipv4.ip_nonlocal_bind = 1` on the host avoids that.

Printhub's roles only cover actions taken through Printhub. Anyone who can reach a printer directly (Fluidd, Bambu Studio, its MQTT port) bypasses them. If you share the tailnet with people you don't fully trust, use the tailnet policy so that only the Printhub host and the agents reach the printers, and share the Printhub device with friends rather than adding them to the tailnet.

## Behind a reverse proxy on a public hostname

Printhub can be served at, say, `https://printhub.example.com` through Traefik, Caddy or similar, while it stays reachable on the private network. Create the admin account over the private address first: until an admin exists, whoever opens the setup screen becomes the admin.

- Give the proxy a fixed address on a Docker network shared with Printhub, and set `PRINTHUB_TRUSTED_PROXIES` to that one address, not the whole network: connections to the published port can come from the network's gateway, and trusting it would let anyone set the forwarded headers. Printhub logs the list at start, refuses `/0` and warns about very wide ranges.
- **Cloudflare in front of the proxy:** have the proxy trust Cloudflare's `X-Forwarded-For`, and add Cloudflare's published ranges to `PRINTHUB_TRUSTED_PROXIES` after the proxy's address. Otherwise every visitor arriving through one Cloudflare location counts as the same client.

  ```sh
  echo "PRINTHUB_TRUSTED_PROXIES=172.30.0.2,$({ curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6; echo; } | grep . | paste -sd, -)"
  ```

  After signing in through the hostname, check that `remoteAddress` in Printhub's log is your own address. Cloudflare's free plan caps request bodies at 100 MB, so upload larger files over the private address.
- Set `PRINTHUB_PUBLIC_URL` to the https address and leave `PRINTHUB_SECURE_COOKIES` on `auto`.
- Agents can use the public address as their hub (`https://…`, over `wss`).

**Sign-in throttling** is always on: at most 10 failed sign-ins per 15 minutes from one address (IPv6 counted per /64), and 5 per 15 minutes for one username across all addresses. Past a limit, sign-ins are refused with a message saying how long to wait. A locked username can still be tried 5 times per 15 minutes from an address it signed in from in the last 30 days, so a stranger guessing cannot keep its owner out. Counts live in memory (at most 100,000 addresses and 100,000 usernames, about 60 MB when full) and are never dropped early; when full, sign-ins that need a new entry are refused until the oldest expires. Everyone reaching Printhub through `tailscale serve` shares one address, and so shares the per-address limit.

## Printers and the agent

Printers on the Docker host's own LAN can be driven by the hub itself (**This server (built-in)**). Printers anywhere else go through the **Printhub agent**: one executable on a PC on the printers' LAN, installed as an OS service. It runs the printer drivers and a camera relay, keeps one outbound connection to the hub, and opens no ports. Printer secrets reach it in memory only; on disk it keeps just the hub address and its key. While the hub is unreachable it keeps running its printers and reports what happened when it reconnects.

1. In Printhub, open **Settings → Agents → Add agent**, name it after the PC and copy the key (`pha_…`, shown once). The page also shows the install command for each OS, ready to copy.
2. **Windows:** download `printhub-agent-windows-x64-setup.exe` from the [Releases](https://github.com/YoruDev-Ryland/printhub/releases) and run it. It asks for the hub's address and the key. The setup isn't code-signed, so Windows may say it protected your PC: choose **More info → Run anyway**.

   **Linux and macOS** (or Windows without the setup): download the zip for the PC (`printhub-agent-linux-x64`, `-linux-arm64`, `-macos-arm64`, `-macos-x64` or `-windows-x64`) and extract all of it (on macOS, with `unzip` in Terminal). Then install as root or administrator. `install` asks for the address and the key if you leave them out:

   ```sh
   sudo ./printhub-agent install --hub <hub address> --key <key> --name "Workshop PC"
   # Windows, in an administrator PowerShell:
   .\printhub-agent.exe install --hub <hub address> --key <key> --name "Workshop PC"
   ```

   The service starts at boot and restarts within 5 seconds if it stops.
3. Add printers under **Settings → Printers → Add printer** and pick the agent under **Connected through**.

**As a container.** On a Docker host on the printers' LAN, the agent can run from the image `ghcr.io/yorudev-ryland/printhub-agent` instead (amd64 and arm64). That also suits a hub whose own container is kept off the LAN. It takes the hub's address and the key from its environment and keeps nothing on disk, so it needs no volume and no published ports:

```yaml
services:
  printhub-agent:
    image: ghcr.io/yorudev-ryland/printhub-agent:main
    environment:
      - PRINTHUB_HUB_URL=https://printhub.example.com
      - PRINTHUB_AGENT_KEY=${PRINTHUB_AGENT_KEY}   # from Settings → Agents; keep it in .env or an env_file
    init: true
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    restart: unless-stopped
```

It runs as an unprivileged user, and its health check passes while it is connected to the hub. A container does not update itself: pull the new image (`:main` follows the hub's image; release tags such as `:0.3` are published too).

**Updates.** Agents installed as a service update themselves. The hub looks for a new release every hour, and **Settings → Agents** shows an **Update to …** button next to any agent with a newer release. With **Auto-update** on (the default), the hub updates an agent on its own, but only when none of that agent's printers is printing, paused or in an error. If you update by hand while one is, the page asks you to confirm first. A print running on the printer keeps going during an update: the agent is gone for a few seconds, and so is its camera.

Every release carries `agent-manifest.json`, which lists each zip's SHA-256, and an Ed25519 signature of that manifest. The signing key stays offline with the maintainer, who signs only zips that GitHub attests were built by this repository's workflow from the release tag. An agent installs only a release that is:

- signed by a key built into it,
- newer than the version it runs,
- the zip whose checksum the manifest lists.

The OS's service manager runs the update as administrator or root, outside the agent itself. It checks all of the above again, installs the new version with the same settings, and puts the old version back if the new one does not keep running.

Agents older than 0.3.0 can't update themselves. Run the setup, or `install` from a newer zip, once on those PCs. Leave the address and key empty to keep the ones it has. After that, updates come from the hub.

`printhub-agent status` shows whether the agent runs and when it last reached the hub. Logs are in `journalctl -u printhub-agent` (Linux), `/Library/Logs/Printhub Agent/` (macOS) or `%ProgramData%\Printhub Agent\logs\` (Windows). `printhub-agent uninstall [--purge]` removes it. The PC only needs to reach the hub's address: no subnet routes, no open ports.

### Bambu Lab printers

Bambu printers are reached over the local network (MQTT over TLS on 8883, the camera on 322, files on 6000 or FTPS on 990), never through the Bambu cloud.

1. On the touchscreen, turn on **LAN Only**, then **Developer Mode**, and **LAN Only Liveview** for the camera. Without Developer Mode the printer is shown read-only: status, camera and light work; controls and printing don't.
2. Note the serial number (**Settings → Device**) and the 8-character access code (**Settings → LAN Only**; it changes when LAN Only is turned on again). Give the printer a fixed IP address.
3. In Printhub, add the printer with the driver **Bambu Lab (LAN)**: host, serial and access code, connected through the agent on its LAN. Keep **Verify certificate** on. If a P2S camera stutters, try **Camera via → Through ffmpeg**.

Bambu printers print `.gcode.3mf` files from Bambu Studio or OrcaSlicer. `printhub-agent probe-bambu --host <ip> --serial <serial>` on the agent PC shows what a printer supports; it asks for the access code on the terminal.

## Notifications

Each person sets their own under the account menu → **Notifications**: an [ntfy](https://ntfy.sh) topic (subscribe to the same topic in the ntfy app, then press **Send a test**) and what to hear about for each kind of event. Site admins can add a Discord webhook per printer under **Settings → Notifications**.

## Updating and backups

```sh
docker compose pull && docker compose up -d
```

Database changes are applied at start-up. The whole state is the `./data` directory. Back it up while Printhub keeps running:

```sh
docker compose exec printhub printhub-backup                   # everything
docker compose exec printhub printhub-backup --no-timelapses   # without the videos
```

The archive lands in `data/backups/` and belongs to `PUID:PGID`. Keep `PRINTHUB_SECRET_KEY` with your backups, but stored separately. To restore, stop Printhub, unpack an archive into an empty `./data`, and start it again with the same key.

Timelapse pictures and videos stay under `data/timelapses` until someone deletes them. A long print on a high-resolution camera can take a few gigabytes while it runs.

## Cameras

Browsers never connect to a camera. Every stream goes through Printhub, which checks that the viewer may see that printer. Printers on an agent use the agent's own go2rtc. Printers the hub drives itself use the `go2rtc` container from `compose.yaml`, which publishes no ports, keeps camera addresses off disk, and has every listener except its API switched off.

## Development

Node 24 and npm workspaces.

```sh
npm ci
npm run typecheck
npm test
cp .env.development.example .env.development   # then set PRINTHUB_SECRET_KEY (openssl rand -base64 32)
npm -w @printhub/server run dev            # API on :8080, loads .env.development; data in apps/server/data
npm -w @printhub/web run dev               # UI on :5173, proxies /api
docker compose -f compose.dev.yaml up -d   # go2rtc on 127.0.0.1:1984 for cameras
```

Build the agent for the machine you're on with `npm -w @printhub/agent run build:exe`.

## Releases

GitHub Actions builds a multi-arch (amd64, arm64) image on every push to `main` and on `v*` tags, and publishes it to `ghcr.io/<owner>/printhub`, and the agent's image to `ghcr.io/<owner>/printhub-agent` the same way. The agent workflow builds and smoke-tests the agent as an OS service on Windows x64, Linux x64 and arm64, and macOS arm64 and x64. On each of them it also updates a throwaway build to another one, signed with a throwaway key, the way the hub updates agents. On Windows it builds and tests the setup. On `v*` tags it attaches the zips and the setup to the release.

Once those are attached, the maintainer signs the release: `node apps/agent/build/sign-release.mjs vX.Y.Z` (the key lives in `~/.config/printhub/agent-release-key.pem`, never in the repository). Hubs offer only signed releases. To add a new key, put it in `AGENT_RELEASE_KEYS` (`packages/shared/src/agent-release.ts`) and ship a release signed with the old key before you retire it.

## Licence

Printhub is free software under the [GNU Affero General Public License v3.0 or later](LICENSE). You may use, change and share it. If you run a modified version for other people, including over a network, you must offer them its source under the same licence. The vendored go2rtc player in `apps/web/src/vendor/go2rtc` keeps its own MIT licence.
