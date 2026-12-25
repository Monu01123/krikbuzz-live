# Krikbuzz Live architecture

[Live match](https://krikbuzz.freemyip.com/) · [Setup and verification](README.md#verify) · [HTTP and WebSocket contract](README.md#api-contract)

**A delivery becomes visible only after it commits.** The scorecard, prediction results, reconnect protocol and AI answers all use the same stored deliveries. A fan can lose signal, reconnect to a different hub and continue from the last ball their browser applied.

## Runtime

The [Compose deployment](compose.yaml) runs on one AWS EC2 machine. [Caddy](deploy/proxy.caddy) terminates TLS and routes new connections round-robin to healthy Node.js hubs. Each open WebSocket stays on its accepting hub. Both hubs serve the same mobile web app and HTTP API.

```mermaid
flowchart TD
    Fan["Browser and service worker"] <-->|HTTPS and WSS| Proxy["Caddy"]
    subgraph VM["One EC2 machine"]
        Proxy <-->|3000| A["Hub A · API, WebSockets, simulator, commentary"]
        Proxy <-->|3001| B["Hub B · API and WebSockets"]
        A <-->|Read and write| DB[("SQLite WAL · persistent volume")]
        B <-->|Read and write| DB
        A <-->|Publish and subscribe| R["Redis Pub/Sub"]
        B <-->|Publish and subscribe| R
        A --> Model["Ollama · Qwen 2.5 3B"]
        B --> Model
    end
```

Only A has the automatic timer enabled. Either hub can process an authenticated admin's manual delivery. The hubs share Ollama's network namespace, which explains the proxy targets `ollama:3000` and `ollama:3001`. Whisper Tiny English runs in the app processes using the same read-only model files.

## One delivery from start to finish

1. Every 2.5 seconds, [`simulate()`](src/server.js) requests one of nine weighted outcomes. The interval controls the time between balls. The separate one-second latency target measures delivery to connected fans.
2. [`addBall()`](src/store.js) starts a SQLite `BEGIN IMMEDIATE` transaction before reading the last sequence and match state. [`deliver()`](src/cricket.js) computes the next state and a public ball with `seq + 1`, the outcome, the score after that delivery and the next prediction window.
3. The transaction inserts the ball, updates the snapshot, settles completed predictions and, when appropriate, records the innings highlights and voids outstanding picks. A failed transaction rolls back the group.
4. After commit, the writing hub sends the delivery to its local fans and publishes a short sequence notification. Other hubs read the missing database rows in order. A unique publisher ID prevents a hub from handling its own [Redis message](src/redis.js).
5. Commentary runs asynchronously. A wicket also schedules a separate push job on the committing process. Replays and Redis notifications cannot trigger that job a second time.

### Scoring and identity

| Field | What it identifies |
| --- | --- |
| `matchId` | The single public stream, `demo`, which loops through Mumbai vs Chennai exhibitions |
| `seq` | A unique delivery, including every wide and no-ball, across all exhibitions and restarts |
| `innings` | An increasing internal ID used to keep predictions and statistics separate between innings |
| `score.inningsNumber` and `score.edition` | The first or second innings and the exhibition number shown to fans |
| `legalBalls` and `overDeliveries` | Legal deliveries in this innings and all attempted deliveries in the current over |

For example, a wide at 24/1 after 3.0 overs changes the score to 25/1, closes the fourth over to predictions and leaves the legal count at 18. A single and a four then make it 30/1 after 3.2 overs. That means 20 legal balls, so the run rate is `30 × 6 / 20 = 9.00`.

An innings ends at 30 legal balls, ten wickets or a successful chase. The second team needs the first total plus one. The simulator models one extra for each wide or no-ball and omits combinations such as a boundary off a no-ball.

## Ordered reconnect

On page load, [the browser](public/app.js) requests `GET /api/matches/demo/state`. One read transaction returns a consistent match snapshot including the latest 36 balls. The browser opens its socket from that sequence, covering any deliveries committed while the HTTP response was in flight.

During a network interruption, the running page keeps its last applied sequence. In this example the fan changes hubs and misses three balls.

```mermaid
sequenceDiagram
    participant F as Fan
    participant A as Hub A
    participant D as SQLite
    participant B as Hub B
    A->>F: ball 100
    Note over F: Connection drops
    A->>D: Commit balls 101, 102, 103
    F->>B: /ws?matchId=demo&since=100
    B->>D: Read seq greater than 100 in order
    D-->>B: 101, 102, 103
    B->>F: ball 101
    B->>F: ball 102
    B->>F: ball 103
    B->>F: ready with lastSeq 103
    Note over F: Render the caught-up score once
    A->>D: Commit 104
    A-->>B: Redis notification for 104
    B->>D: Read committed tail
    D-->>B: 104
    B->>F: live ball 104
```

- **Handoff.** [`catchUp()`](src/server.js) initially keeps the socket outside the live set. It reads up to 128 rows per batch, yielding between batches and checking the latest sequence again. Setting the socket cursor, joining the live set and queuing `ready` happen in one synchronous callback. A concurrent writer can commit during that callback, but the local Redis handler runs afterward.
- **Duplicates and gaps.** Each hub tracks its observed sequence. Each socket tracks the last ball queued. The browser ignores duplicates and reconnects from its last applied sequence if it sees a gap. It applies replayed balls in memory and renders once at `ready`. The visible feed retains the latest 36.
- **Slow connections.** Replay pauses above 128,000 queued bytes. Live fan-out disconnects a socket above 256,000 queued bytes. Retries start at 300 ms and double up to five seconds.
- **Repair.** A missed Redis signal can be repaired by a later signal or the two-second SQLite check. Recovery can exceed the one-second latency target. Only ball events advance the cursor. Chat, leaderboard, commentary and summaries use live events and a best-effort snapshot refresh.
- **HTTP history.** `GET /api/matches/demo/balls?since=N` fixes an upper sequence at the start, streams ordered batches and waits when the response buffer fills. An active match cannot extend the request indefinitely.

## State and write rules

SQLite uses write-ahead logging, full synchronization and foreign keys. Both hubs share one local database file. Read transactions can see a consistent snapshot while a different connection commits. Writes serialize. The database calls are synchronous and lock contention can delay a hub's event loop.

| Tables | Enforced behavior |
| --- | --- |
| `match_state`, `balls` | Current state and ordered history. The pending commentary index lets the worker resume unfinished jobs after restart. |
| `users`, `sessions` | [Signup](src/auth.js) creates a fan. An environment setting seeds an admin. Passwords use salted scrypt. Only the digest of a random seven-day bearer token is stored server-side. Logout revokes the session. |
| `predictions` | The primary key is `(user_id, innings, over_number)`. The window check and insert share a write transaction, so two competing requests cannot both win. A duplicate or late pick returns 409. |
| `chat`, `request_attempts` | The rolling per-user limit counts attempts across both hubs, including blocked attempts. The sixth attempt in ten seconds returns 429. Only approved text is saved and broadcast. |
| `innings_summaries` | Three verified highlights and their selection status for each completed innings. |
| `push_identity`, `push_subscriptions` | A shared application key pair and browser subscriptions. The database contains private data and stays outside source control. |

At six legal balls, the over total includes extras. An exact bucket earns 10 points, an adjacent bucket earns 3 and the other bucket earns 0. The leaderboard excludes void picks and orders by total points, exact picks, then user ID. An innings ending mid-over voids unsettled picks.

## AI boundaries and failure behavior

[`src/ai.js`](src/ai.js) constrains model output separately for each task. Ollama runs Qwen on the VM. Inference and the simulator share CPU, so heavy inference can still affect response times.

| Task | Model's role | What the application verifies |
| --- | --- | --- |
| Commentary | Select one of three sentences derived from the delivery. | Broadcast a factual line immediately with status `pending`. Accept only a verified choice, then save and send a `commentary` event keyed by `ballSeq`. Errors can trigger a 15-second cooldown and factual fallback. |
| Ask the Match | Classify paraphrases into one of seven topics or `UNKNOWN`. Common questions can use direct rules. | The server computes the answer and its sequence from a SQLite read snapshot. Top scorer sums bat runs across this exhibition, excluding extras. Unsupported requests receive a refusal. A wrong classification can still select the wrong statistic. |
| Chat | Return `ALLOW` or `BLOCK` after a local abuse filter. | Blocked text returns 422. A configured but unavailable model or malformed decision returns 503 before persistence. |
| Innings summary | Choose which of three verified highlights leads. | The final score, leading batter or tie, and boundary counts come from stored deliveries. A model failure leaves the factual summary available. |

## Browser and offline features

- [The service worker](public/sw.js) caches the application files and tries the network first. The browser separately saves the latest scorecard, recent deliveries and summary. Offline reload shows that saved score with an offline label.
- [Wicket alerts](src/push.js) require an opt-in subscription and browser push relay. The service worker can show an alert while the match tab is hidden. Expired subscriptions are removed on 404 or 410.
- [Voice capture](public/voice.js) sends up to 12 seconds of 16 kHz mono audio to [the server](src/voice.js). Whisper transcribes it in memory. The resulting English question uses the same Ask endpoint as typed input.

## Capacity and recovery

The first explicit limit is the WebSocket upgrade check at **1,000 clients per hub**. Two evenly balanced hubs have a ceiling of 2,000 connections. This is a code limit, not a capacity measurement. Losing the VM affects both hubs. Losing hub A stops automatic deliveries until it recovers. Monitor sequence age alongside HTTP health.

At 100,000 viewers, one ball and one commentary event every 2.5 seconds imply about **80,000 socket sends per second** on average, with bursts for each event. A larger deployment would need measured per-hub capacity, multiple machines, shared durable storage such as PostgreSQL with a unique `(match_id, seq)`, simulator failover, randomized reconnect delays and separate inference workers. With asynchronous database reads, buffer live events through replay and merge them by sequence before joining the live feed.

## Reproducing the checks

See [setup and prerequisites](README.md#verify). The checks measure different parts of the system.

| Test | Evidence |
| --- | --- |
| [Cricket](test/cricket.test.js) and [contract](test/contract.test.js) | Scoring, duplicate picks, roles, moderation, delayed AI, persistence, snapshot consistency and ordered replay |
| [Live](scripts/verify-live.js) | Three common deliveries to 50 ready clients, a sub-second timing check for each reception, reconnect and HTTP replay |
| [Redis](scripts/verify-redis.js) | Two processes, 25 clients per hub, a dropped notification, 140 missed deliveries replayed on the other hub and a shared chat limit |
| [AI](scripts/verify-ai.js), [voice](scripts/verify-voice.js) and [push](scripts/verify-push.js) | Real-model decisions on fixtures, browser audio capture and a background wicket alert |
