# OpenBot Talk

**English** · [한국어](README.ko.md)

A messenger-first web UI for talking to OpenBot agents that run on different machines, with voice calls. It sits on top of a [peers-bridge](https://github.com/insightflo/peers-bridge) hub and does not modify the hub: the UI is a separate static app served at `/talk` on the same origin.

<p>
  <img src="screens/impl-desktop-call.png" width="72%" alt="Desktop: server-grouped agent list, conversation, and a docked call panel">
  <img src="screens/impl-mobile-call.png" width="24%" alt="Mobile: full-screen call">
</p>

Names, servers and messages in the screenshots are test data.

## Status

| Area | State |
| :-- | :-- |
| `/talk` messenger and call UI | Implemented |
| Automated check against an unmodified peers-bridge v0.5.1 hub (`test/e2e-verify.mjs`) | Passes locally |
| Production deployment (`deploy/`) | Written, not deployed yet |
| Message round trip between two real servers | Not verified |
| Real voice call with a microphone (turn-based or LiveKit) | Not verified |

## What it does

- **Messenger first.** The conversation list and the chat are the main screen. Topology, peer registration and voice settings stay in the hub's own `/dashboard`.
- **Agents grouped by server.** Each `openbot-host` is a section with its connection state. Agents with the same name on different servers are told apart by a server chip.
- **Two separate status signals.** A dot shows whether the agent is connected. A chip shows what it is doing: `작업 중` (working, with elapsed time), `확인 필요` (needs attention), or the number of queued messages.
- **Delivery state under each message.** Sending, accepted by the hub, delivered, queued until the agent comes online (with cancel), or failed (with retry).
- **Guarded broadcast.** The "all agents" room shows how many agents will receive the message and needs a second click to send.
- **Calls next to the conversation.** A docked panel on desktop, full screen on mobile with a call bar that stays visible when minimized. You can keep reading and typing during a call. States: connecting, listening, working, speaking, reconnecting, plus recovery screens for a denied microphone, blocked audio playback and voice processing errors.
- **Two call modes.** LiveKit WebRTC when the hub has LiveKit configured, turn-based (speech-to-text, then text-to-speech) otherwise.

The design decisions and acceptance criteria are in [UI-SPEC.md](UI-SPEC.md) (Korean). The rollout plan is in [PLAN.md](PLAN.md) (Korean).

## Repository layout

| Path | Contents |
| :-- | :-- |
| `talk/` | The `/talk` app: plain HTML, CSS and JavaScript, no build step |
| `proxy/server.mjs` | Local same-origin proxy: serves `/talk` and forwards everything else to the hub |
| `deploy/` | Docker Compose, nginx and Traefik routing for a server deployment |
| `test/e2e-verify.mjs` | End-to-end check against an unmodified hub |
| `prototype/` | The original clickable UI prototype with example data |
| `screens/` | Screenshots |

## Run locally

You need [Bun](https://bun.sh) (for the hub), Node.js 18 or later (for the proxy), and Python 3.10 or later (for the OpenBot bridge).

**1. Start the hub.**

```bash
git clone --depth 1 --branch v0.5.1 https://github.com/insightflo/peers-bridge.git
cd peers-bridge
mkdir -p .dev
CLAUDE_PEERS_PORT=7911 CLAUDE_PEERS_DB=.dev/peers.db CLAUDE_PEERS_ATTACHMENT_DIR=.dev/attachments bun broker.remote-hub.ts
```

**2. Start the proxy** in a second terminal, from this repository.

```bash
HUB_URL=http://127.0.0.1:7911 node proxy/server.mjs
```

**3. Open** <http://127.0.0.1:7915/talk/>. The list is empty until an agent is connected.

**4. Connect the OpenBot on this machine.**

1. In OpenBot, turn on **Local scripts** for each agent you want to talk to: agent settings (side panel of the agent's chat) > Permissions.
2. Run the bridge from the `peers-bridge` folder:
   ```bash
   CLAUDE_PEERS_BROKER_URL=http://127.0.0.1:7911 CLAUDE_PEERS_NAME=OpenBot-Mac python3 openbot_bridge.py
   ```
3. Open <http://127.0.0.1:7915/dashboard>, click the host card and register the agents. They then appear in `/talk`.

To connect an OpenBot on another machine, run the same bridge there and point `CLAUDE_PEERS_BROKER_URL` at a hub it can reach. That needs the hub on a public HTTPS address; see the next section.

Proxy settings: `TALK_PROXY_PORT` (default `7915`), `TALK_PROXY_HOST` (default `127.0.0.1`), `HUB_URL` (default `http://127.0.0.1:7911`).

## Deploy on a server

`deploy/docker-compose.yml` runs two containers behind Traefik on one hostname:

- `peers-bridge`: the hub image pinned to `ghcr.io/insightflo/peers-bridge:0.5.1`, no host port published, self-update off.
- `talk-web`: nginx serving `talk/` under `/talk`.

Traefik sends `/talk` to `talk-web` and everything else to the hub, so both share one origin. The hub rejects API calls whose `Origin` host differs from the request host, which is why `/talk` cannot be hosted on another domain.

```bash
cd deploy
cp .env.example .env && chmod 600 .env
# set TALK_DOMAIN and CLAUDE_PEERS_HUB_TOKEN (openssl rand -hex 32) in .env
docker compose up -d --build
```

The compose file expects an external Docker network named `traefik_proxy` and a `letsencrypt` certificate resolver. Change both to match your Traefik setup. This deployment has not been run yet.

## Voice calls

- **Turn-based** works without LiveKit. It uses the hub's `POST /api/voice/transcribe` and `POST /api/voice/tts`, and falls back to the browser's own speech features when the hub has no speech keys.
- **Real time** needs LiveKit and a text-to-speech key set in the hub's voice settings, and the hub's `services/livekit-stt-worker/worker.py` running. The LiveKit browser SDK is loaded from a public CDN when a call starts.

## Test

The check starts its own hub and proxy on spare ports, so nothing else needs to be running. It needs a clean clone of peers-bridge v0.5.1 (no local changes) and takes a couple of minutes.

```bash
PEERS_BRIDGE_DIR=/path/to/clean/peers-bridge node test/e2e-verify.mjs
```

Add `--serve` to keep the hub and proxy alive afterwards for manual testing in a browser.

## Security

- The hub token can send instructions to every connected agent, and those agents can run commands on their machines. Treat it like a remote shell credential: use a long random value, HTTPS only, and never commit `.env`.
- `/talk` keeps the token in the browser's `localStorage` and never puts it in a URL.
- HTML attachments open in a sandboxed frame without `allow-same-origin`.

## License

No license has been chosen for this repository yet. peers-bridge is a separate project under AGPL-3.0 and is not included here.
