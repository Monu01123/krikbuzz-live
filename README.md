# Krikbuzz Live

A mobile-first cricket match centre for the Round 2 full-stack challenge. Mumbai and Chennai play a continuous loop of five-over exhibitions. Match ID `demo` stays the same. The simulator delivers a ball every 2.5 seconds, and sequence numbers keep increasing across overs, innings, exhibitions and process restarts.

## Run it locally

Use Node.js 22.16 or later and npm.

```powershell
npm.cmd ci
npm.cmd start
```

Open [the local match centre](http://127.0.0.1:3000). The scoreboard, replay, signup, predictions, leaderboard, chat and offline scorecard work without external services. The default database is `data/krikbuzz.sqlite`. Copy `.env.example` to `.env` to set a different port, point to a different SQLite file, or configure a provider and admin.

### Run with a real local model

Start Ollama and use `ollama list` to check for `qwen2.5:3b`. If it is missing, run `ollama pull qwen2.5:3b`. Add these lines to the project's ignored `.env`, then restart Krikbuzz. Ollama's local chat endpoint accepts requests without an API key. [Ollama OpenAI-compatible endpoint](https://docs.ollama.com/api/openai-chat-completions)

```dotenv
HOST=127.0.0.1
LLM_PROVIDER=ollama
REQUIRE_LLM=1
```

If the first request is loading the model, warm it with `ollama run qwen2.5:3b "Reply with READY."` before testing. `GET /api/matches/demo/state` returns the configured provider and model. In fresh WebSocket events, a ball starts with `commentarySource: "pending"` and an asynchronous update can set it to `"ai"`. Ask responses identify the classifier in `classifiedBy` and the scorecard snapshot in `seq`.

| Setting | Effect |
| --- | --- |
| `LLM_PROVIDER=ollama` | Uses the local Ollama model. The endpoint must be on loopback. |
| `LLM_API_KEY` | Enables a hosted OpenAI-compatible provider. Store it in `.env` or your host's secret settings. |
| `LLM_BASE_URL`, `LLM_MODEL` | Ollama defaults to `http://127.0.0.1:11434/v1` with `qwen2.5:3b`. Hosted inference defaults to Groq with `openai/gpt-oss-20b`. |
| `LLM_TIMEOUT_MS` | Model request timeout. Defaults to 20 seconds for Ollama and 3.5 seconds for hosted inference. |
| `REQUIRE_LLM=1` | Requires a provider configuration at startup. Run the AI acceptance test to verify inference. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Seeds one admin on an unused email. Signup always creates a fan. Changing the env password after seeding does not rotate the stored password. |
| `VOICE_MODEL_DIR` | Override the local English Whisper model directory. Defaults to `data/voice/whisper-tiny.en`. |

Without a provider, the app uses scorecard commentary, deterministic question matching, and local keyword filtering. With a configured provider, an unavailable or invalid moderation response returns HTTP 503 so unreviewed messages stay out of the chat. All posted chat attempts count toward the five-per-ten-second user limit.

## Verify

```powershell
npm.cmd test
npm.cmd run verify:ai
npm.cmd run verify:live -- http://127.0.0.1:3000
```

`npm test` checks cricket rules and persistence, the HTTP contract, concurrent predictions, duplicate and late picks, moderation, asynchronous commentary, and 50 WebSocket clients. It uses a fake provider to test behavior under a controlled delay.

`npm run verify:ai` starts an isolated in-memory match on a temporary local port and uses the configured model, with Ollama as its default. It covers all nine delivery outcomes and checks that each reaches WebSocket clients before its model-selected commentary, and that the commentary survives a replay. The model selects from sentences built from verified ball data, so an invented shot, dismissal method or score cannot enter the feed. The test also checks that ordinary cricket criticism passes, a targeted insult returns 422 and stays out of chat, a paraphrased top-scorer question returns the exact database result, and an unsupported question is refused.

The AI check also finishes the fixture innings. It verifies that the model selects the lead from three scorecard highlights and that the summary reaches WebSocket clients and is saved.

`npm run verify:live` measures three deliveries across 50 clients, disconnects a client, and verifies ordered WebSocket and HTTP replay. Run it against the eventual public HTTPS origin from a clock-synchronized machine.

For the browser check, open two windows, create a fan, place a prediction, and wait for the next over to complete. Send chat and watch it appear in the other window. Ask **Who is the top scorer?**, then **What is the weather?**. Reload at a narrow viewport, go offline with developer tools, and reload again to see the cached score labelled offline. Re-enable the network to catch up.

### Redis fan-out across two local instances

Start Docker Desktop and run a local Redis broker. An existing Redis instance is fine. If it uses another address, set `REDIS_URL` before running the test.

```powershell
docker run --rm -d --name krikbuzz-redis-local -p 127.0.0.1:6379:6379 redis:7-alpine
npm.cmd run verify:redis
```

The test starts two Node processes on ephemeral ports with a temporary database and channel. It compares the same deliveries across 25 clients per hub, drops one Redis notification, and reconnects a client from A to B after 140 missed deliveries. It verifies that those 140 frames arrive once and in sequence before live delivery resumes. It also verifies chat fan-out and the shared rate limit.

To run the interactive demo, start these commands from the project directory in two PowerShell terminals. Keep the same SQLite file, Redis URL, and Redis channel in both terminals. The simulator and commentary worker run on A.

**Terminal A**

```powershell
$env:HOST = '127.0.0.1'
$env:PORT = '3000'
$env:REDIS_URL = 'redis://127.0.0.1:6379'
$env:SIMULATOR_ENABLED = '1'
npm.cmd start
```

**Terminal B**

```powershell
$env:HOST = '127.0.0.1'
$env:PORT = '3001'
$env:REDIS_URL = 'redis://127.0.0.1:6379'
$env:SIMULATOR_ENABLED = '0'
npm.cmd start
```

Open [hub A](http://127.0.0.1:3000) and [hub B](http://127.0.0.1:3001). A delivery commits to SQLite before its sequence is published. The receiving hub reads the committed tail in order and skips frames each socket already received during replay. It also checks the database tail periodically so a missed Redis notification can be repaired. Client reconnects can use either hub because the replay history is shared. [Redis Pub/Sub delivery semantics](https://redis.io/docs/latest/develop/pubsub/)

Both hubs currently run on one machine, where SQLite WAL can coordinate access to the same local file. A deployment across separate machines needs shared storage such as Postgres and a designated simulator. The Render Blueprint still starts a single instance.

### Wicket push notifications

Open the match centre in a regular Chrome or Edge window. Click **Enable wicket alerts** and allow the site to show notifications. You can switch tabs after enabling alerts. Use **Disable wicket alerts** to remove the subscription.

The local server saves browser subscriptions and one application-server key pair in SQLite. Only the hub that commits a wicket sends an alert. A service worker displays it separately from the scoreboard connection. The browser's push relay forwards the encrypted alert, so the local test needs internet access even though the app runs on loopback. [Web Push API](https://developer.mozilla.org/en-US/docs/Web/API/Push_API)

```powershell
npm.cmd run verify:push
```

The test uses installed Edge on Windows or Chrome, an isolated browser profile, and a temporary local match. It opts in, switches to another tab, verifies that the match tab is hidden, and bowls a dot followed by a wicket. It checks that only the wicket displays an alert and that disabling alerts removes the subscription. Set `PUSH_BROWSER_PATH` to choose another Chrome or Edge executable.

### Ask the Match by voice

```powershell
npm.cmd run setup:voice
npm.cmd start
```

Setup downloads the English Whisper Tiny model once. The **Ask by voice** shortcut beside the match title jumps to the microphone button. Select the button there, allow microphone access, and ask a short question. Select **Stop recording** or wait for the 12-second limit. The transcript appears in the question field and is submitted through the existing scorecard-grounded Ask route. If an in-app browser blocks microphone access, open the local match URL in a regular Chrome or Edge window.

The browser sends 16 kHz mono audio to the local Krikbuzz server. Audio stays in memory and the model transcribes it locally. On the recommended Ollama setup, the question classification and scorecard answer also run locally. [Sherpa-ONNX Whisper Tiny English model](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/whisper/tiny.en.html)

Wait for **Listening** before speaking. The app shows the raw transcript and a corrected question for a few known cricket mishearings, such as “done rate” becoming “run rate”. You can edit the question before asking again.

```powershell
npm.cmd run verify:voice
npm.cmd run verify:voice -- --run-rate
```

The test asks “Who is the top scorer?” through the browser's microphone capture path using a WAV fixture and checks that the answer matches a fixed delivery in SQLite. On Windows it creates the fixture with the installed speech synthesizer. Set `VOICE_TEST_WAV` to supply your own WAV of that question or `VOICE_BROWSER_PATH` to select a Chrome or Edge executable.

## API contract

All match examples use `demo`. JSON POSTs take `Content-Type: application/json`. Protected routes take `Authorization: Bearer <token>`. Over numbers start at 1. Use the response's `window.innings` and `window.over` for predictions. The internal innings ID increases across exhibitions while the UI shows innings 1 or 2 within the current exhibition.

| Method and path | Payload or behavior |
| --- | --- |
| `GET /api/health` | `{"status":"ok"}` |
| `POST /api/auth/signup` | `{"email","password","name"}` → token and fan user |
| `POST /api/auth/login` | `{"email","password"}` → token and user |
| `GET /api/matches` | Match metadata, latest score and sequence |
| `GET /api/matches/demo/balls?since=42` | Every persisted delivery with sequence strictly greater than 42 as of the start of the request |
| `GET /api/matches/demo/state` | Atomic snapshot with recent balls, scoreboard, chat, predictions leaderboard, and latest summary |
| `WS /ws?matchId=demo&since=42` | Ordered `ball` frames with increasing `seq`, followed by `ready`, then live frames |
| `POST /api/matches/demo/predictions` | Fan token and `{"innings":1,"over":2,"bucket":"6-10"}`. A late or duplicate pick returns 409. |
| `GET /api/matches/demo/leaderboard` | Ranked fans by points, then exact picks |
| `POST /api/matches/demo/chat` | Fan token and `{"text":"Great over!"}`. Blocked posts return 422. Rate-limited posts return 429. |
| `POST /api/matches/demo/ask` | `{"question":"Who is the top scorer?"}` → answer and, for supported questions, the sequence used |
| `POST /api/matches/demo/transcribe` | 16 kHz mono signed PCM16 little-endian, `Content-Type: application/octet-stream` → raw `transcript` and the `question` to submit |
| `GET /api/matches/demo/push` | Public application-server key for the browser's push subscription |
| `POST /api/matches/demo/push`, `DELETE /api/matches/demo/push` | Save or remove the opted-in browser subscription |
| `POST /api/matches/demo/simulate` | Admin token. Immediately commits one delivery. |

Events for commentary, chat, leaderboard and innings summaries have their own `type`. Only `type: "ball"` advances the replay cursor. A prediction earns 10 points for the correct bucket, three for either adjacent bucket, and zero otherwise. The first delivery of an over closes the prediction window, including a wide or no-ball. Predictions for an incomplete over or an unplayed over are void when the innings finishes.

## Walkthrough

| Time | Demonstrate | Code to understand |
| --- | --- | --- |
| 0–4 min | Show a delivery, a wide, and the scoreboard on a phone viewport | `cricket.js` keeps legal deliveries separate from runs and calculates run rate from legal balls. |
| 4–8 min | Disconnect one client while another stays live. Show its cursor and ordered replay on reconnect. | `store.js` commits the ball and score in one transaction. `server.js` reads the range after the cursor in batches of 128. The final tail check and live registration happen in one JavaScript turn. |
| 8–11 min | Sign up, submit a pick twice, then watch a completed over settle. | The SQLite primary key enforces one pick per user, innings and over. The transaction checks the window and writes the prediction. The delivery transaction settles the over. |
| 11–15 min | Ask for the top scorer, then ask a question outside the match. Post one allowed chat message and one blocked message. | `ai.js` classifies questions into approved queries. Numbers and player names come from SQLite. Commentary reads only delivery facts and reaches fans in a separate event. |
| 15–18 min | Show the two-hub Redis test and discuss load. | At 100,000 fans, per-socket buffers, outbound bandwidth and reconnect bursts matter first. Each current hub caps sessions at 1,000. Keep one simulator and use shared Postgres for replay when the hubs move to separate machines. |
| 18–20 min | Show offline reload and explain which conditions you verified. | The worker caches the public shell. The browser caches the last scorecard locally and resumes from the saved sequence. |

## Five-session plan for Round 2

| Session | Focus | Exit check |
| --- | --- | --- |
| 1 | Score engine, API contract, recurring simulator and persistent state | Confirm wides and no-balls add runs without advancing the over. Restart the process and check that the sequence continues. |
| 2 | WebSocket, reconnect and initial deployment | Pass the local 50-client script. Once hosting is approved, get HTTPS and WSS working against the public URL early. |
| 3 | Auth, predictions and chat | Prove a fan cannot simulate. Race two picks, test a late pick, check 10/3/0 scoring, and show chat rejection and rate limiting. |
| 4 | Real provider, grounded answers and mobile UI | Verify live AI commentary, allowed and blocked chat, exact top-scorer answers, refusal, and cached offline scorecard. |
| 5 | Submission and walkthrough rehearsal | Re-run the 50-client test on public HTTPS, inspect the site from a second network, and rehearse the walkthrough with the code open. |

Lock down the 38 points for realtime and AI early. The offline scorecard and three innings highlights are implemented. Give additional bonus work time only after the public acceptance checks pass.

## Prepare the public link

### One Linux VM with local inference

Use `compose.yaml` on a Linux VM you can keep running during judging. The VM runs Caddy, Redis, two Krikbuzz hubs, and Ollama. Hub A owns the simulator. Both hubs share SQLite and its push identity on a named volume. Redis and Ollama stay private to the stack. Setup services download the speech and language models once and save them in volumes.

For a zero-budget AWS deployment, confirm that Billing shows an active **Free account plan** with enough credits and time remaining to cover judging. The Free Plan ends after six months or when credits run out, whichever comes first. AWS lists `m7i-flex.large` (2 vCPUs, 8 GiB of memory) and `gp3` storage as Free Tier eligible for qualifying accounts. Verify eligibility in your chosen region before launching, and run the public checks below to measure CPU inference on that instance. [AWS Free Plan terms](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) · [EC2 Free Tier eligibility](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-free-tier-usage.html) · [M7i-flex specifications](https://aws.amazon.com/ec2/instance-types/m7i/)

1. Install Docker Engine and the Compose plugin on the VM. Copy this source checkout to the VM. [Docker Engine installation](https://docs.docker.com/engine/install/)
2. Copy `deploy/vm.env.example` to `.deploy.env`. Set `PUBLIC_SITE` to a hostname pointing at the VM. Set a unique admin email and password, and a contact URI for `PUSH_SUBJECT`. Use ports 80 and 443 for Caddy and allow them through the VM firewall. [Caddy HTTPS setup](https://caddyserver.com/docs/automatic-https)
3. From the checkout, start the stack. The first run needs internet access to download the model files.

```sh
docker compose --env-file .deploy.env up -d --build
docker compose --env-file .deploy.env ps -a
docker compose --env-file .deploy.env logs --tail=80 proxy hub-a hub-b ollama pull-model setup-voice
```

The setup containers finish after the downloads. The proxy, both hubs, Redis, and Ollama should continue running. Keep the named volumes when restarting or deploying a new version to preserve match data and push subscriptions.

If you don't have a domain, set `PUBLIC_SITE` to the VM's public IPv4 address and `CADDY_CONFIG=./deploy/Caddyfile.ip` in `.deploy.env`. Caddy requests and renews a short-lived IP certificate from Let's Encrypt. Keep the public address assigned through judging and verify the `https://` link in a fresh browser. [Let's Encrypt IP certificates](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability/)

To add a submission hostname to an existing IP deployment, point its DNS A record at the VM. Set `PUBLIC_HOSTNAME` to that name and `CADDY_CONFIG=./deploy/Caddyfile.ip-and-hostname`, then recreate only the proxy with `docker compose --env-file .deploy.env up -d --no-deps proxy`. Both HTTPS origins use the same match data. Returning fans can sign in and subscribe to push again on the new origin.

If you need to use a public HTTPS tunnel from the VM, set `PUBLIC_SITE=:80`, `HTTP_BIND=127.0.0.1:3080`, and `HTTPS_BIND=127.0.0.1:3443`. A persistent tunnel can forward to port 3080 on that VM. Check the final public hostname before submitting. [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel)

Verify the submitted URL from a separate network while the VM is running:

```sh
npm run verify:live -- https://YOUR-PUBLIC-URL --require-ai --require-voice
```

Then use a fresh browser to sign up, make a prediction, check that chat moderation rejects an abusive message, and try voice Ask, offline reload, and wicket alerts. Watch the deployed AI commentary for several overs to check that the VM keeps up with the simulator.

### Single-instance hosted provider option

A Render Blueprint and Dockerfile are included. The Blueprint asks for provider and admin secrets through the host, uses one always-running service and mounts a persistent disk for SQLite. Use a repository with this project at its root, import the Blueprint, and set the secrets in the host's environment settings. The supplied Render configuration uses paid compute and disk. [Render Blueprint reference](https://render.com/docs/blueprint-spec) · [Persistent disks](https://render.com/docs/disks) · [WebSocket requirements](https://render.com/docs/websocket)

A continuous 2.5-second simulator can make about 34,560 commentary requests per day before chat, Q&A, or innings summaries. Verify the provider account's request and token limits and budget. Allow some headroom for delayed responses. [Groq rate limits](https://console.groq.com/docs/rate-limits) · [Groq chat compatibility](https://console.groq.com/docs/openai)

Before submitting, rerun `verify:live` on the public HTTPS origin and verify that fresh deliveries transition to `commentarySource: "ai"`. Exercise the chat, predictions, moderation and Ask routes on that same origin. Keep the service available through judging.

The Render Blueprint runs one app instance with SQLite. The VM Compose configuration uses the shared-file Redis topology. The bonus features implemented are the offline scorecard, wicket push notifications, and voice Ask the Match.
