# HomieRun production build plan

**Design review · 15 December 2026 · Proposed v1**

The repository contains the [game concept](README.md) and this implementation specification. Development, infrastructure provisioning, field trials and release qualification are pending. The target is an invitation-only game for friends using foreground mobile browsers. The source repository is public.

**Start here** · Assign [W00](#worker-assignments) first. Merge the shared contract and local harness before parallel work. The [test matrix](#acceptance-tests) gives each worker reproducible completion criteria. Only a maintainer can mark the [release gates](#release-gates) complete against recorded evidence.

[Rules](#game-rules) · [Pocket Mode](#pocket-mode) · [GPS](#location-and-fairness) · [Future mobile apps](#future-scope-for-native-background-tracking) · [Architecture](#architecture) · [API](#api-contract) · [Workers](#worker-assignments) · [Tests](#acceptance-tests) · [Deployment](#deployment-and-operations)

## Review findings

| Problem in the first plan | Decision for this build | How to check it |
| --- | --- | --- |
| Players gather at the QR code within catching distance. | Give everyone a configurable head start before scoring, default 30 seconds. | Replay identical coordinates during dispersal and round one. |
| A 15% shrink from 200 m moves the edge 30 m. The old 10-second break assumed a player at the edge could move 3 m/s. | Preview the next circle and budget at least one second per meter of shrink. | Assert the schedule below and walk it in the field. |
| Browser location can pause in a hidden tab. Stationary phones may provide sparse updates. | Offer Pocket Mode to keep the game visible, track gaps from accepted fixes and show recovery instructions. | Test stationary play, app switching and screen lock on physical phones. |
| A single location or reusing one player's old fix can produce phantom catches. | Pair distinct usable observations, reset uncertain evidence and measure misses as well as false catches. | Run the pair fixtures and distance trials. |
| Role-dependent acknowledgements, subscriptions or early finishes can reveal the secret. | Use a single public projection of state for every participant through round one. | Compare actual response bodies for every role, including eliminated players. |
| Relying on a player to fetch results leaves abandoned matches unfinished. | Advance on requests and run an independent scheduled sweep through the same state machine. | Disconnect every client, run the sweep and check deletion. |
| Independent frontend and database releases can race. | Promote one tested commit through staging and production with migration and compatibility checks. | Rehearse a failed deploy with a match in progress. |

## Game rules

### Product requirements

- Players scan a lobby QR code on their phones. The leader configures the game and participates in it.
- Select exactly `n` distinct taggers from `m` players. Everyone, including each tagger and the leader, learns the identities together at the end of round one.
- Active rounds default to **5, 4, 3, 2 and 1 minute** in that order. The leader may supply a custom duration list and a catch distance in meters.
- A hider is caught by proximity to a tagger and disqualified for crossing the active map boundary. The zone shrinks at the end of every nonfinal round. The next boundary takes effect for scoring after the transition period.
- **Pocket Mode ships in the browser release.** Players can put an unlocked phone in their pocket with the game visible. Tracking through a device lock belongs to the [future mobile release](#future-scope-for-native-background-tracking).

### Proposed v1 defaults

These choices resolve details left open by the game concept. Implement them as a versioned ruleset. Tune the numbers with the [field protocol](#field-protocol) and update the fixtures and ruleset version together. Existing matches keep their frozen settings.

| Input | Default and validation |
| --- | --- |
| Players | 3–20 including leader. One playing member per guest per lobby, one unfinished lobby per guest. All roster members must be ready to start. |
| Taggers | Default 1, integer from 1 through `m − 1`. Revalidate against the locked roster. Assign once using a server-side cryptographically random ordering of the roster, taking the first `n`. Keep the same roles until finish. |
| Durations | Integer seconds, default `[300, 240, 180, 120, 60]`. Allow 1–10 rounds, 30–900 seconds each, sum at most 3,600 seconds. The single-round variant reveals roles with results. |
| Zone | Leader chooses a center and starting radius of 100–3,000 m, default 200 m. A 3 km radius spans 6 km across. Keep the center fixed and shrink by an integer 5–30% per transition, default 15%. Validate every generated radius at or above 50 m. |
| Movement time | Leader sets dispersal to 15–900 s, default 30 s. Each break defaults to the computed walking allowance. The leader may extend individual breaks up to 1,800 s. Preview the full schedule before confirming. |
| Catch distance | Integer 15–100 m, default 25 m. Require at most half the smallest radius. Show the violated constraint and let the leader adjust the configuration. |
| Scoring | A catch or disqualification is permanent for that match. Taggers outside the zone cannot catch anyone. No respawn, role transfer or forced reassignment. |
| Visibility | Show each player's own position, accuracy circle, active and next zones, timer and roster. Other players' coordinates stay private throughout. Hide eliminations as well as roles until the reveal. |

### Large parks and custom boundaries

Use a circle for an open area. For a park with an irregular perimeter, the proposed **park outline** setting lets the leader draw a fixed perimeter, then place a shrinking circle inside or across it. The legal zone is the intersection of the two. A 3 km radius by itself can spill far beyond the park. Show the exact playable shape for each round before anyone gets ready.

- Accept a simple closed GeoJSON Polygon in longitude, latitude order with 3–100 distinct vertices and one outer ring. Reject self-intersections, holes, duplicate edges and a center outside the perimeter. The leader can trace around a road that touches the edge. Interior exclusion islands need a later geometry extension.
- On the server intersect the perimeter with each scheduled disk in an appropriate local metric projection. Validate that each result is one connected polygon with positive area, contains a centered disk of radius `max(50 m, 2 × catchM)`, and has strictly less area than the previous round. If the circle fully encloses the park for successive rounds, prompt the leader to reduce the radius or move the center. Return a preview from the same geometry code used at start. [PostGIS intersection](https://postgis.net/docs/ST_Intersection.html)
- Use a solid green edge for the current zone, a dashed white preview for the following zone and red shading outside the active zone. Include text labels and a countdown. Keep the next zone visible during active play so players can start moving early. During the break display the new target and time until enforcement. The final round has no next zone.
- The walking allowance assumes a direct path on level ground. For irregular zones, check the route in person and extend the break for paths, fences or detours. Straight-line distance is a warning aid. Avoid suggesting a route across obstacles.

### Match clock and phase transitions

Use UTC timestamps and half-open intervals `[start, end)`. At a deadline the next phase takes precedence. On start, freeze the settings, roster and assignments, then generate and persist the complete schedule. For round `i` starting at 1, compute `radiusM[i] = round(startM × (1 − shrinkPct / 100)^(i − 1), 3)` in decimal arithmetic from the original radius. The minimum break after a nonfinal round is `max(15, ceil((radiusM[i] − radiusM[i+1]) / 1 m/s))` seconds. Use the leader's override when present and valid. Display total wall time before start. At 3,000 m with 15% shrink the first step is 450 m, so the first break alone lasts at least 7 minutes 30 seconds. The default five durations at this radius take 39 minutes 26 seconds including default dispersal and breaks.

| Phase | Entry and exit | Scoring and visibility |
| --- | --- | --- |
| `waiting` | Create, join, edit, ready. A roster that passes start validation enters dispersal. | Location preflight only. Clear readiness on settings changes. |
| `dispersal` | Run the configured head start after the leader starts. Show “Spread out” and a countdown. | Roles sealed. Discard preflight evidence. |
| `active` | Run the scheduled duration. Accept fixes only for the current active round. | Round one scores privately. Later rounds publish eliminations as they commit. |
| `intermission` | Switch to the smaller target, show the distance back inside and count down. Enter the next active round at its scheduled start. | Reveal at the first round's end, even if all hiders were eliminated earlier. Clear pair and exit evidence. Suspend scoring and gap accounting. |
| `finished` | After round one, finish whenever all hiders have terminal outcomes, or at the final deadline. Evaluate results once. | Publish permitted results and stop location collection. A new game gets a fresh lobby and invite. |
| `cancelled` | Leader closes a waiting lobby, or a maintainer stops an unsafe or compromised match. | Stop tracking, purge location data and show cancellation without awarding a win. Pre-reveal cancellation keeps roles sealed. |

**Default schedule fixture** · Times are elapsed since Start. Total time is 17 minutes 7 seconds, including 15 minutes of active play, 30 seconds of dispersal and 97 seconds of breaks.

| Round | Radius (m) | Start | End | Break (s) |
| --- | ---: | ---: | ---: | ---: |
| 1 | 200.000 | 00:30 | 05:30 | 30 |
| 2 | 170.000 | 06:00 | 10:00 | 26 |
| 3 | 144.500 | 10:26 | 13:26 | 22 |
| 4 | 122.825 | 13:48 | 15:48 | 19 |
| 5 | 104.401 | 16:07 | 17:07 | 0 |

### Outcomes and interruptions

1. During round one, continue normal fix collection, acknowledgements and tracking warnings for **everyone**, even after a private elimination. The reveal publishes assignments and accumulated outcomes in one transaction. If the same deadline also finishes the match, send one finished snapshot.
2. A confirmed elimination takes precedence over a tracking gap. At finish, each remaining hider with sufficient coverage survives. A remaining hider with insufficient coverage is unverified. A tagger with no recent usable fix cannot catch anyone.
3. If at least one hider survives, the hiders win. If every hider is caught or disqualified, the taggers win. Otherwise the result is incomplete. If the combined tagger stream has insufficient coverage and a hider would win, mark the match incomplete. Record a reason code for each incomplete result.
4. A dropped connection never pauses the match. Before start the leader can remove a member and invalidate the old invite, hand leadership to another member or cancel. An absent leader may rejoin with the same guest session. An abandoned waiting lobby expires after 30 minutes without a member heartbeat, with a two-hour absolute lifetime. During play the server clock runs independently of the leader.
5. Offer **Stop sharing** to every player at all times. Stop local watches immediately. Before start this clears readiness. During play remove that player's latest fix and evidence when the request reaches the server. Apply normal gap rules, allow a fresh consent and fix on return, and keep withdrawal private during round one. Loss of the guest session prevents reclaiming that seat by nickname or QR alone.

### Mystery boxes

**Proposed, off by default.** The leader may place 1–10 boxes on the map. They give players a goal in round one without giving a role away. A game without boxes behaves and replies exactly as before.

| Topic | Rule |
| --- | --- |
| Placing | The leader picks every spot, so that none lies in a road, in water or on private ground. The whole 20 m circle around a box must lie inside the first zone. A game with boxes needs at least two rounds. |
| Collecting | Only in round one. One usable reading within 20 m of a box collects it. Every player may collect one box in total, and a box never runs out, so nobody can tell from it who has been there. |
| Round one | A player sees only “no box” or “box held” on their own phone. Collecting depends on their own position alone, so a player who was eliminated in secret collects like everyone else. |
| Opening | Boxes open at the reveal. A tagger gets **Sonar**. A hider gets **Shield** or **Danger sense** with equal chance. The phone tells its owner only. An eliminated player gets nothing. |
| Shield | Blocks the first catch after the reveal by itself. The hider then cannot be caught for 30 seconds. Both phones are told. It does not help outside the zone. |
| Danger sense | Warns while a tagger is within the catch distance plus 50 m. |
| Sonar | 30 seconds into every round, and every 60 seconds after that, gives the distance to the nearest hider still in play as within 50, 100 or 200 m, or says that none is within 200 m. A round of 30 seconds is too short for it. |

Every power works without a tap, because phones are in pockets. Powers use readings that are at most 10 seconds old and accurate enough to score. The numbers are starting values for the [field protocol](#field-protocol).

### Snitching and taunts

**Proposed, both off by default.** Two separate settings for games of at least two rounds. Nothing about them exists before the reveal, because a button or a clue would give a role away. A game without them behaves and replies exactly as before.

| Topic | Rule |
| --- | --- |
| Snitch offer | After the reveal a hider who is caught gets one chance per game to snitch instead of being out, if at least two other hiders are still in play and not deciding themselves. Their phone shows the choice for about 10 seconds. The server waits 13 seconds, since a phone may hear of it up to 3 seconds late, and never past the end of the round. No answer, or **Accept the catch**, means caught. Leaving the zone meanwhile still counts. |
| Snitching | The server picks one of the other hiders at random and prefers one with a usable reading. Only the tagger who made the catch learns that hider's name, the compass direction in eight steps and the distance to the nearest 20 m, all as of that moment. The clue stays for 30 seconds. |
| Head start | The snitch cannot be caught for 20 seconds. The tagger's phone counts down with them. |
| Being snitched on | That hider's phone warns “Someone snitched on you” for 30 seconds. It never says who. Nobody else hears of any of it. |
| Taunt | Once per round after the reveal, a hider with a usable reading may taunt with one of three sounds, until 10 seconds before the round ends. Every tagger still in play sees who it is, the direction and the rough distance for 5 to 8 seconds. The sound plays on phones that have sound on. |
| Reward | A taunter who is still in after 60 more seconds of play has a **Shield**. Breaks do not count. It works like the one from a [mystery box](#mystery-boxes), which goes first. Shields from taunts do not add up. |

A shield goes before a snitch offer. Coordinates never leave the server. A clue is stored as a direction and a rounded distance, and only until the round ends. The lobby tells everybody before they get ready that these settings show a rough position to taggers.

## Location and fairness

### Browser behavior

Explain the purpose, retention, foreground requirement, map provider and stop control before requesting permission. Use HTTPS on phones. A local dev server reached through plain HTTP on a LAN IP is unsuitable for this test. Start `watchPosition` with high accuracy, zero cache age and a finite timeout. Retain the newest reading in memory. If the last capture is over 6 seconds old, try one fresh `getCurrentPosition` at a time, with backoff. Avoid resubmitting a cached capture as fresh evidence. Report denied permission, timeout, weak signal and network loss separately.

A watch has no guaranteed sampling interval. Hidden pages may stop receiving fixes. On return to the foreground, resync the phase and time, discard buffered movement and acquire a fresh reading. Offer a screen wake lock when supported and reacquire it on visibility changes if requested. Stop watches, timers and wake locks on exit. After the reveal, eliminated players switch to spectator sync without sending location. On final results, stop polling. [W3C Geolocation](https://www.w3.org/TR/geolocation/) · [MDN watchPosition](https://developer.mozilla.org/en-US/docs/Web/API/Geolocation/watchPosition) · [Screen Wake Lock](https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API)

### Pocket Mode

**Player promise** · Pocket Mode keeps the game page open on a dark screen while the phone stays unlocked. Manual lock, switching apps or power-saving behavior can interrupt GPS. Explain this before entry with “Keep your phone unlocked and this tab open.” Use the same game clock, location stream, permissions and scoring rules as the map view.

| Event | Required behavior |
| --- | --- |
| Enter | Offer **Pocket Mode** during dispersal, play and intermission. From a user tap, request a screen wake lock if available. Show “Keeping screen awake” only while a live lock is held. On denial or unsupported browsers, explain that the screen may sleep and offer retry or return to map. |
| In pocket | Use a near-black full-screen view with minimal text, round timer, tracking health, wake-lock status and urgent boundary warnings. Suspend map rendering and gestures. Continue foreground GPS, heartbeat, deadline refreshes and coverage checks. Dark colors alone cannot control hardware brightness or guarantee battery savings. |
| Prevent accidental input | Ignore taps through the overlay. Hold **Return to map** for 1.5 seconds with progress feedback. Cancel on early release, pointer cancellation or lost visibility. Provide a keyboard and screen-reader alternative. Keep **Stop sharing** separately accessible in one action. |
| Alerts | Give visible feedback for weak tracking, a near boundary, transition, reveal and match end. Let the player opt into audio or vibration with a tap. Detect support, tolerate denied playback, throttle repeated cues and leave text available. Before reveal, sound, vibration and screen changes must remain independent of hidden roles and outcomes. [Vibration support](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/vibrate) · [Browser audio restrictions](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay) |
| Lock released or page hidden | Observe the wake-lock sentinel's release event and document visibility. Clear the awake indicator immediately when execution permits. Warn on release while visible. On resume, fetch current state first and acquire a new fix. Request a new wake lock only if Pocket Mode is still wanted and the player is eligible. Prevent duplicate watchers or wake-lock requests. |
| Exit | Returning to the map releases the Pocket Mode wake lock and restores the map without restarting location tracking. Withdrawal, visible elimination, cancellation and finish also stop the location watch, alerts and pending lock requests. Release any lock that resolves after exit. |

**Fairness on interruption** · The match clock keeps running while the phone sleeps. Apply the same 10-second freshness and 30-second coverage rules below to all clients. A sleeping phone supplies no fresh evidence. A gap alone cannot prove a boundary violation or catch. On return show the player's own tracking status and whether coverage was lost, without exposing a hidden elimination. The server makes the final decision. Test interruption rates before considering automatic disqualification for tracking loss.

### Server adjudication

These are proposed detection rules for a casual game. Accuracy is an estimate in meters. GPS drift, walls, device differences and spoofed coordinates remain limitations. Field evidence determines whether a particular catch setting is playable. [MDN accuracy](https://developer.mozilla.org/en-US/docs/Web/API/GeolocationCoordinates/accuracy) · [PostGIS ST_DWithin](https://postgis.net/docs/ST_DWithin.html)

1. **Accept one new reading per heartbeat.** Check membership, phase, round, unique fix ID, finite WGS84 coordinates, positive accuracy and monotonically increasing capture time. Keep fix deduplication and preflight checks independent of public revision. Use `geography(Point,4326)` with longitude first. Compare against the database clock after locking. Send capture time adjusted by the client's measured server offset. Reject samples older than 10 s, over 2 s in the future or captured outside the current active interval. Use server receipt time for coverage. Treat device time as an input to validate, never as authority to reopen a phase.
2. **Qualify a fix.** Start with `accuracyM ≤ min(15, catchM / 2)`. Require this for readiness, coverage and scoring. In the waiting room require the uncertainty circle entirely within the initial circle. A rejected, old or missing fix cannot increment evidence. A new poor-quality measurement invalidates pending evidence for that player. Expire all pending evidence after 10 s. A heartbeat without a new reading does not refresh any timer on a fix.
3. **Classify the boundary.** Let `d` be distance to the center, `a` accuracy and `R` current radius. Inside means `d + a ≤ R`. Outside means `d − a > R`. All other readings are uncertain. For a park outline, also classify the fix against the perimeter using the nearest edge distance in meters. A fix inside the perimeter by at least its accuracy margin qualifies as inside that perimeter. A fix outside by more than its margin qualifies as outside. Combine both constraints by treating either confirmed outside as outside, both inside as inside and all other cases as uncertain. Require two consecutive outside readings from the same hider, 2–10 s apart, for disqualification. An inside or uncertain reading resets the exit streak. An uncertain player cannot participate in a catch. Show a local “Move inward” warning near the edge.
4. **Evaluate proximity on either player's update.** Check exits first. For each eligible tagger–hider pair, both newest fixes must be inside, at most 10 s old, captured within 5 s of each other and at most `catchM` apart using `ST_DWithin`. Store a first observation with both fix IDs and times. Confirm only on another qualifying observation within 10 s where **both** IDs have changed and each capture is at least 2 s newer than its first. An asynchronous update reusing one still-valid counterpart may wait for the other fix. A measured separation over the threshold, loss of eligibility or expiry clears that pair. Start a new streak with the next qualifying observation.
5. **Commit once.** Exits take precedence over catches in the same evaluation. Earlier committed terminal outcomes stand. If multiple taggers qualify simultaneously, record one catch with the lowest immutable tagger seat ID for deterministic attribution. Remove evidence involving an eliminated hider. Clear all fixes and evidence between rounds. Keep only the minimum timestamps and counters needed for coverage and retry handling.
6. **Measure gaps.** For each active interval, examine the time from start to first accepted fix, between accepted fixes, and from last accepted fix to end. Include the entire interval if no fixes arrive. A gap over 30 s or an entire round without a fix marks coverage insufficient permanently. At 10 s show a warning. Apply the same interval calculation to the union of all tagger fixes to detect total loss of tagger coverage. Calculate gaps incrementally and finalize tails even with zero clients. Breaks and dispersal are excluded.

## Future scope for native background tracking

**After v1** · Evaluate packaging the React client with Capacitor for iOS and Android so players can lock their phones or change apps during a match. Preserve QR entry through browser links and app deep links. Keep the existing guest, sync, scoring and cleanup contracts.

- W00 defines a small location provider interface for permission checks, start, stop, timestamped fixes and availability changes. W03 implements the foreground browser provider. Keep wake-lock and Pocket Mode UI concerns in the web client. Native dependencies and platform projects belong to a future milestone.
- A future mobile worker must implement or evaluate a maintained background location bridge. Capacitor's standard Geolocation plugin lacks direct background support. Use Core Location background updates on iOS and a location foreground service with a persistent notification on Android, subject to the relevant permissions. Verify that fresh fixes can actually reach the server while JavaScript is suspended. [Capacitor Geolocation](https://capacitorjs.com/docs/apis/geolocation) · [Apple background location](https://developer.apple.com/documentation/corelocation/handling-location-updates-in-the-background) · [Android location permissions](https://developer.android.com/develop/sensors-and-location/location/permissions)
- Before shipping, verify permission revocation, lock and unlock, battery saver, OS suspension, offline recovery and immediate stop on withdrawal or match end. Compare delivery gaps, battery drain and outcomes across mixed browser and native lobbies. Keep stale-sample rejection and offer clear recovery when the OS interrupts delivery.

## Architecture

### Decision record

**Proposed for v1** · The maintainers own these choices. The scale target is up to 20 players per lobby and a pilot of five simultaneous full lobbies. Confirm capacity on the selected provider tiers before admitting that load.

| Component | Decision and rationale | Revisit when |
| --- | --- | --- |
| Mobile client | React, TypeScript in strict mode, Vite, React Router, npm. MapLibre GL JS with MapTiler tiles. Generate QR codes locally with `qrcode`. Use the phone camera's normal URL handler. | Field trials show map performance or availability problems on target phones. |
| Identity | Supabase anonymous Auth, Turnstile for hosted signup, same-browser session recovery. Use a separate random seat ID in public responses. | Players need cross-device recovery or persistent profiles. |
| Game authority | Supabase Postgres, PostGIS and narrowly scoped RPCs. One transaction serializes updates within each lobby. A single scheduled job processes overdue phases and cleanup in bounded batches. | Lock waits or compute exceed the load budget after profiling. Consider a per-room process only after measuring. |
| Updates | One foreground heartbeat every 3 s per player during play, with an optional fresh fix and the client's latest public revision. Return a snapshot on change. Use the same cadence for waiting and spectating. Fetch immediately on resume and phase deadlines. | If healthy devices miss the 5 s propagation target, measure private Realtime invalidations with heartbeat recovery. |
| Hosting and delivery | Cloudflare Workers static assets for HTTPS. GitHub Actions runs tests and orchestrates Supabase migrations followed by Wrangler deployments. One deployment workflow per target avoids competing release triggers. | Add a gateway if measured abuse or privileged server integrations require one. |
| Verification | Vitest, pgTAP, API integration tests with real guest tokens, Playwright and a synthetic load runner. | Reassess after each field trial and incident. |

The earlier Realtime design required a second delivery path, reconnect handling and a permissioned publication. Frequent client requests already give us an update channel. Polling trades up to one interval of extra latency for fewer moving parts. A strict deadline refresh handles the reveal. Measure battery consumption and payload volume. Keep game tables out of Realtime publications. Supabase documents limitations on row filtering for delete events. [Postgres Changes](https://supabase.com/docs/guides/realtime/postgres-changes)

```mermaid
flowchart LR
    Web[Cloudflare static assets] --> Phone[Phone browser]
    Tiles[MapTiler] --> Phone
    Phone -->|Guest login| Auth[Supabase Auth]
    Phone -->|HTTPS with guest JWT| API[Supabase Data API]
    API -->|Versioned RPC| Rules[Postgres rules and PostGIS]
    Rules -->|Member snapshot| Phone
    Cron[Supabase Cron] -->|Advance and purge| Rules
```

### Database ownership and invariants

Use a dedicated exposed `api` schema for versioned RPCs and an unexposed `game` schema for data and helpers. Keep extension functions schema-qualified. Only public projections cross the API boundary. Commit numbered SQL migrations, role grants, indexes, deterministic synthetic fixtures and pgTAP assertions together.

| Relation in `game` | Required fields and constraints |
| --- | --- |
| `lobbies` | UUID primary key, leader seat, status, settings, settings version, public revision, invite digest and code digest, creation, activity and expiry times. Unique active invite and code digests. Use the lobby row as the serialization lock. |
| `members` | Lobby, opaque seat UUID, guest subject, normalized nickname, readiness version, last heartbeat and ready-fix receipt. Unique seat, guest and case-folded name within lobby. Partial unique guest index for current participation. Release participation at terminal state or removal. |
| `matches` | One per lobby. Frozen ruleset version, center, optional park outline, schedule anchor, phase, current index, next deadline, revealed time, terminal reason and result. Index due nonterminal matches by deadline. |
| `rounds` | Primary key (match, index), start, end, radius, optional clipped zone geometry and break. Positive durations, contiguous schedule with breaks, strictly decreasing radii. |
| `assignments` and `outcomes` | One immutable role per match seat. At most one terminal outcome per match seat. Store round, reason, decision time and optional tagger seat. Foreign keys must keep seats within the same match. |
| `latest_fixes`, `pair_evidence`, `exit_evidence` | One latest fix per seat, one pending row per ordered pair or hider. Scope by match and round. Index expiry. Store short-lived times and IDs for proof, never a movement trail. |
| `coverage` | Last qualified receipt, round sample count and persistent gap flags per seat plus the aggregate tagger stream. Carry flags across rounds. |
| `request_keys`, `rate_buckets` | Actor, operation, request UUID, keyed command digest, outcome reference and expiry. Separate short-lived fix identifiers and capture watermark. Store neither request bodies nor individual location hashes in command history. |

**Transaction order**

1. Derive the actor from the verified guest JWT. Check input shape, throttle and verify access before acquiring expensive locks. For create/join serialize by guest before locking the lobby. For existing lobby work lock the lobby first, then recheck membership and privileges. Use the same lock order in all paths, including cleanup.
2. Sample `clock_timestamp()` after the lock. Advance every elapsed boundary in order, closing coverage and purging evidence at each transition. Anchor future phases to the persisted schedule. Lock waits and delayed callbacks cannot add time. A stale command returns a structured error **after committing** any due transitions. An uncaught exception would roll those transitions back. [PostgreSQL row locking](https://www.postgresql.org/docs/current/explicit-locking.html) · [PostgreSQL clock functions](https://www.postgresql.org/docs/current/functions-datetime.html)
3. Resolve retries before mutating. Validate the expected settings version, round and eligibility. Apply one command, evaluate evidence, settle wins and increment the public revision only for a visible change. Construct the authorized response from the same transaction. A retry returns the original operation reference and current permitted state. Never replay an old snapshot or duplicate a score. For leave or cancel, permit only the original caller to retrieve a minimal receipt after losing membership.
4. Run a Cron sweep every minute using bounded batches of due rows with `FOR UPDATE SKIP LOCKED`. Call the same transition function. Repeat on the next tick if busy. Alert on overdue work. Deadlines apply on the next request even when Cron is late. Provision a separate expiry pass for stale data. Test the jobs under their actual database roles. [Supabase Cron](https://supabase.com/docs/guides/cron/quickstart)

## API contract

W00 owns the end-to-end fixtures, TypeScript request and response schemas and a version manifest. Expose POST RPCs in schema `api` with names ending in `_v1`. Use one JSON argument named `input`, UUIDs for IDs, RFC 3339 UTC timestamps with milliseconds, integer seconds for durations and explicit meter units. Every call requires a guest session. Requests containing a claimed actor, role, outcome or server time are invalid. Define allowlists per operation.

| RPC base name | Input in addition to `requestId` | Successful behavior |
| --- | --- | --- |
| `create_lobby` | `name, settings, inviteToken, joinCode` | Create the leader's seat and waiting lobby. Leader browser generates a 128-bit opaque token and an 8-character unambiguous random code with Web Crypto. Validate format and store digests. On collision regenerate. |
| `join_lobby` | `name` and exactly one of `inviteToken, joinCode` | Resolve invite, check capacity and phase, return seat and snapshot. Same-session re-entry resumes the existing seat. |
| `resume` | Optional `lobbyId` | Return own current lobby or authorized unexpired results for a known lobby. Works after invite revocation. |
| `preview_zones` | `settings` | Validate candidate settings and return zone previews, minimum breaks and total duration for a signed-in creator or leader. Rate-limit geometry work and discard candidate data after the response. |
| `manage_lobby` | `lobbyId, settingsVersion, action` and action-specific payload | Leader actions `replace_settings`, `rotate_invite`, `remove_member`, `transfer_leader`, `cancel`. Rotation uses a fresh token and code. A waiting non-leader can `leave`. On removal or leadership transfer, revoke the current invite immediately. The remaining leader can issue a new invite. Recheck permissions under lock. |
| `set_ready` | `lobbyId, settingsVersion, ready` and preflight fix when true | Validate inside zone, GPS quality and freshness. Store readiness and receipt time. Keep preflight coordinates transient. Heartbeats refresh the ready check. |
| `start_match` | `lobbyId, settingsVersion, expectedRevision` | Leader only. Check exact roster and settings, all ready under that version, all ready fixes within 10 s. Return the one frozen match and dispersal deadline. Revoke invites. |
| `sync` | `lobbyId, knownRevision, roundIndex, fix?` | Advance time, refresh heartbeat, optionally process a new fix, return clock, phase deadline, own tracking quality and snapshot if changed. Use null revision for a full fetch and null round outside active play. |
| `stop_tracking` | `lobbyId` | Invalidate latest fix and pending evidence. Revoke readiness if waiting. Re-establish tracking with explicit consent and a new, later capture. |

**Client screens and routing** · `/` offers create or join, `/join` handles the QR or short code, and `/lobby/:id`, `/match/:id` and `/results/:id` render authorized state. The route ID is the lobby UUID throughout. Use the server phase to correct a stale route after reload or deep linking. On expiry explain how to return home. Show a retry option when the server is unavailable. Give the live view a large timer, distance to the edge, a legible status and one-tap access to Stop sharing. Never encode role or outcome in navigation.

**Canonical wire examples** · UUIDs and coordinates below are synthetic. A fix has the same fields in preflight and play. The sample response represents a round-one heartbeat that leaves public revision 12 unchanged.

```json
{
  "input": {
    "requestId": "f317ee76-d511-44e0-9cd8-3bb1bf3d8930",
    "lobbyId": "7ebdaeae-60e6-42dc-bb8b-44832c04b309",
    "knownRevision": 12,
    "roundIndex": 1,
    "fix": {
      "fixId": "aa0f2d03-3c4b-4af5-8d5b-b8eff3a45bc2",
      "lat": 0.001,
      "lng": 0.002,
      "accuracyM": 6,
      "capturedAt": "2026-12-15T10:01:02.000Z"
    }
  }
}
```

```json
{
  "ok": true,
  "serverNow": "2026-12-15T10:01:03.000Z",
  "deadline": "2026-12-15T10:05:30.000Z",
  "revision": 12,
  "tracking": "good",
  "snapshot": null
}
```

- **Envelope** · Every success has `ok`, `serverNow`, `deadline`, `revision`, `tracking` and `snapshot`. Use null for an inapplicable deadline or tracking status. Return a full authorized snapshot for successful commands and resume. For a successful leave, return a minimal acknowledgement with a null snapshot and revision. Sync may omit the snapshot value by returning null only when its client's revision is current. Start the client on a full fetch. For an outdated active round, discard the fix and send `PHASE_CHANGED`. Resync immediately with no fix.
- **Settings** · `{center:{lat,lng}, startRadiusM, parkOutline, shrinkPct, catchM, taggerCount, roundSeconds[], dispersalSeconds, breakSeconds[]}`. `parkOutline` defaults to null for circles. Default missing `dispersalSeconds` to 30 and omitted breaks to automatic. If supplied, `breakSeconds` contains one entry per nonfinal round, each null for automatic or an integer from the computed minimum to 1,800. Revalidate when settings change. Pocket Mode and alert preferences stay on the device. In snapshots include the lobby ID, self seat, leader seat, settings version, settings, public roster, phase, match ID, round index, current and next radii and clipped boundaries, deadline, and public revision as applicable. Render names as plain text, trim and normalize them, require 1–24 visible characters and reject control characters.
- **Redaction** · Build each projection from allowed fields. Before reveal omit assignments, outcome counts, tagger coverage, pair state, catcher IDs and elimination fields entirely. Limit own tracking to `good`, `weak`, `stale` or `off`, derived independently of role. Expose readiness in the waiting room only. After reveal add roles, visible outcomes and own eligibility. At finish add team result and reasons. Omit all boundary coordinates from stored results. No raw player fixes, guest subjects or invite material in any projection.
- **Errors** · Expected errors return `{ok:false, code, retryAfterMs?}`. Define `INVALID_INPUT`, `INVITE_UNAVAILABLE`, `NAME_TAKEN`, `NOT_MEMBER`, `FORBIDDEN`, `STALE_VERSION`, `NOT_READY`, `PHASE_CHANGED`, `RATE_LIMITED`, `CAPACITY_REACHED` and `REQUEST_CONFLICT`. Invalid, expired and unknown invites share a response. On stale version or phase fetch fresh state. Refresh an expired JWT once. Respect retry delays and use bounded exponential backoff with jitter on transient failures. Discard stale fixes. Sanitize database exceptions.
- **Replay and ordering** · Reuse one command UUID on network retry. Reject conflicting payloads with the same actor, operation and UUID. For sync deduplicate fixes by ID and watermark, acknowledging retries without extending coverage. Reject a delayed pre-withdrawal fix using a server cutoff. One in-flight sync per lobby per client. Coalesce timers, ignore older revisions and discard older clock samples. Estimate server offset using the request midpoint and count down with a monotonic clock. At zero show “Syncing” until a verified response arrives.
- **Invite handling** · Use an HTTPS link of the form `/join#<token>`. Capture the fragment in memory and replace the history entry immediately. Show a code fallback. Only the leader's session can redisplay original invite material from session storage. After storage loss or leadership transfer rotate the invite. Regenerate QR on rotation and clear invite state at start. Resolve a valid invite into membership before serving any lobby state. Recheck membership on every sync.

### Security and data lifecycle

- Limit Data API exposure to the intended schema. Revoke default table and function privileges for `PUBLIC`, `anon` and `authenticated`. Grant schema usage and explicitly listed entry points to `authenticated`. Use invoker wrappers with narrowly granted private definer routines, a dedicated least-privilege owner, empty `search_path`, qualified names and explicit `auth.uid()` checks. Keep privileged helpers inaccessible to the API. Apply RLS as defense in depth, test the effective owner policies, and deny raw table access. Anonymous Supabase users receive the authenticated database role. [Securing the API](https://supabase.com/docs/guides/api/securing-your-api) · [Function privileges](https://supabase.com/docs/guides/database/functions) · [RLS](https://supabase.com/docs/guides/database/postgres/row-level-security)
- Enable Turnstile and test shared Wi-Fi admission. Supabase documents a default anonymous signup limit of 30 requests per hour per IP. Reuse existing sessions. Start with database-enforced per-guest limits of 5 creates/hour, 10 join attempts/minute, 20 management commands/minute and 60 syncs/minute with a small burst allowance. Keep withdrawal available. Enforce limits before costly spatial queries. Client controls alone cannot protect direct RPCs. [Guest accounts and cleanup](https://supabase.com/docs/guides/auth/auth-anonymous) · [CAPTCHA](https://supabase.com/docs/guides/auth/auth-captcha)
- Treat public browser keys as visible. Keep service credentials in protected environments. Use a restrictive, tested Content Security Policy, same-origin geolocation permission, frame protection, origin-only cross-origin referrers and no caching for private responses. Allow the correct map, authentication, Turnstile and worker origins. Map requests can disclose the viewed area to the tile provider. Preserve required map attribution. [MapTiler origin controls](https://docs.maptiler.com/guides/developer/credentials/api-key/) · [Attribution](https://docs.maptiler.com/guides/map-design/attribution/add-attribution/)
- Avoid coordinates, tokens, JWTs, display names, role data and request bodies in logs, traces, crash reporting, screenshots and analytics. Inspect database and provider logs using synthetic canary values. Verify cancellation and expiry against live tables, logs and backups. Document provider retention separately from application deletion.
- Expire stale fixes and evidence from use at 10 s. Purge expired rows on a minute sweep, with a target of two minutes on healthy infrastructure. Remove fixes and evidence on withdrawal, phase exit or termination. Purge the map center, park outline, derived zone geometries and invite digests at termination, including copies in settings or command receipts. Keep geometry and center columns nullable for terminal records. Restrict hashes of low-entropy codes to protected tables and omit coordinate-bearing fields from stored retry fingerprints. Use a keyed digest of the full canonical payload for commands whose conflict checks require those fields, with the key stored outside the tables. Discard retry keys and results after 24 hours. Hourly, delete unused anonymous accounts inactive for 24 hours with no current or retained membership, including abandoned signups. Use an activity watermark for all signed-in guests, including guests awaiting a seat. Recheck under lock, batch deletes and verify that a deleted identity cannot access RPCs with an unexpired token. Keep permanent accounts outside the cleanup scope.
- Model the benefit of server authority accurately. The server can enforce timing, authorization and consistency. It cannot prove physical presence from browser-supplied GPS. Keep the pilot invitation-only and avoid ranking or prizes based on these readings.

## Worker assignments

### How to run the build

Use one branch and one isolated checkout per worker. Follow the [communication protocol](COMMUNICATION.md) and [progress board](progress.md) for assignments, active branches, blockers and handoffs. Each worker owns their packet’s handoff file in addition to the paths below. Read the full rules and [relevant contracts](contracts.md) first. A dependency means the named change has landed on the integration branch. Workers with disjoint paths in the same wave may run together.

| Wave | Start after | Assignments |
| --- | --- | --- |
| 0 | Current docs | W00 foundation and contract |
| 1 | W00 | W01 database, W02 browser transport, W03 location and map, W04 delivery |
| 2 | Named dependencies below | W05 lobby rules, W06 match clock, W07 lobby UI, W08 live UI |
| 3 | W05 and W06 integrated | W09 scoring and W10 privacy jobs. W11 wires the client when UI dependencies land. |
| 4 | Integrated game | W12 adversarial and multiplayer tests, W13 load tests, W14 field trials and release |

**Shared files** · W00 creates the root package, lockfile, tooling, route slots, contract types and fixtures. After W00 the integration owner handles shared dependency changes, generated types, route registration, shared fixtures and contract amendments. Reserve a unique timestamp prefix per database change under `supabase/migrations/`. Merge schema and grants before their consumers. Workers may write tests with mocks for independent features, but integration checks must run against migrations applied in order. Never edit a migration already applied to a shared environment.

**Integration boundaries** · W01 publishes signatures for private helpers before W05 and W06 start. W05 owns lobby writes and membership resolution. W06 owns the single snapshot builder, assignment, clock and terminal reducer. W09 connects the public sync and resume endpoints to those helpers. W10 calls the same reducer from scheduled jobs. W00 defines the browser ports for transport, location, screen wake lock and map so W07 and W08 can mount screens without editing the router. Pin fixtures to the API and ruleset versions.

### Work packets

Each row names the exclusive paths, output and tests. Paths and commands below describe the intended scaffold. The repository currently has documentation only.

| ID and dependencies | Ownership and implementation | Completion evidence |
| --- | --- | --- |
| **W00** · first | Root tooling, `src/app/`, `src/contracts/`, `tests/fixtures/`, `supabase/config.toml`, `.github/workflows/ci.yml`. Pin supported Node LTS, npm, Supabase CLI and Wrangler. Scaffold React, strict TS, lint, local Supabase, versioned inputs and projections, fake clock, sample snapshots for each phase and script names below. Document local setup and placeholders in `.env.example`. | A clean clone starts, builds and passes CI with synthetic fixtures. Validate both JSON examples and reject a sealed snapshot containing roles. Export typed interfaces so UI work can run with fixture data. |
| **W01** · W00 | `*_schema.sql`, `supabase/tests/schema/`. Create schemas, PostGIS, relation constraints, indexes, grants, RLS and private auth, throttle, retry and lock helpers. Define the common migration interface and test-only clock strategy. | Schema and locking portions of T01 and T05. Demonstrate a fresh reset, real authenticated calls, denial of direct reads and role separation. |
| **W02** · W00 | `src/transport/`, `tests/transport/`. Implement guest session reuse, CAPTCHA flow, typed RPC adapter, time estimation, retry handling, visibility resync, foreground scheduler and response ordering. | T02, T08 against fixtures. One poll loop survives React remounts, refresh and simultaneous triggers. |
| **W03** · W00 | `src/location/`, `src/map/`, `tests/location/`. Implement permission UI, watch lifecycle, GPS quality, the browser location provider, wake-lock lifecycle, map rendering pause and resume, attribution, circle and park previews and text fallback. Provide a staging-only diagnostics view with aggregate measurements. | T06, T08. Simulate movement, failed wake-lock requests, release races and cleanup. Schedule the early phone trial as soon as W04 lands. |
| **W04** · W00 | `wrangler.jsonc`, `.github/workflows/release.yml`, `ops/`. Define two targets, isolated environment checks, HTTPS SPA fallback, headers, migration sequencing, smoke checks and rollback procedure. | T11. Dry run locally. Maintainer verifies staging with real credentials. Production promotion remains gated. |
| **W05** · W01 | `*_lobby.sql`, `supabase/tests/lobby/`. Implement create, join, resume membership lookup, settings validation, `preview_zones`, management, invite rotation, preflight and readiness. Consume the contract for roster locking. | Lobby portions of T01–T03. Race the final seat, duplicate joins and stale settings. Verify invite expiry, readiness reset and leader transfer. |
| **W06** · W01 | `*_clock.sql`, `supabase/tests/clock/`. Implement schedule with leader-selected dispersal and breaks, assignment, start, phase advancement, outcome reduction and projection helpers. Expose a private transition entry point shared by sync and Cron. Use seeded test data for membership. | Clock and projection portions of T03–T05 and T07. Verify exact default times, reveal, one-round finish and elapsed-phase replay. |
| **W07** · W02, W03 | `src/lobby/`, `tests/lobby-ui/`. Build create, code and QR join, share, radius selection through 3 km, optional park drawing, per-round zone and timing previews, validation, readiness, roster and leader controls against typed adapters. | T02–T03. Exercise missing permission, expired link, invalid zone and disabled start. |
| **W08** · W02, W03 | `src/match/`, `tests/match-ui/`. Build dispersal, live map, deadline states, reveal, transition, spectator, cancellation and results views. Build Pocket Mode with touch protection, accessible exit, opt-in cues, safe stop and recovery controls using W03's provider. | T04, T07–T08. Check sealed fixtures, Pocket Mode entry and exit, weak GPS, one-round results, long names and screen-reader announcements. |
| **W09** · W05, W06 | `*_scoring.sql`, `supabase/tests/scoring/`. Implement sync, stop tracking, circle and park boundary checks, eligibility, evidence, coverage, outcomes and the final wiring of clock and lobby RPCs. Verify privilege grants for every endpoint. | T04–T09 against a reset database. Supply deterministic paired traces and race tests through independent clients. |
| **W10** · W05, W06 | `*_retention.sql`, `supabase/tests/retention/`. Implement scheduled advancement, cancellation, short-lived data purge, guest cleanup, aggregate health checks and overdue alerts using W06 helpers. | T09–T10. Demonstrate safe repeated sweeps, missed ticks, job permissions and active-user protection. |
| **W11** · W07–W10 | Integration owner, `src/app/`, generated bindings and root docs. Wire routes and real providers, verify migrations and replace test adapters in live builds. Keep simulated GPS and debug screens out of production. | Run existing local checks and manually verify T01–T10 ahead of W12 automation. Two separate guest sessions complete a short match through the actual browser app. |
| **W12** · W11 | `tests/e2e/`, `tests/api/`. Automate Playwright contexts, public response inspection, authorization, clock races, Pocket Mode, reconnects and withdrawal. Test with controlled GPS and actual local Auth. | T01–T11. Publish sanitized CI results with failing seeds and exact expected versus observed states. |
| **W13** · W11 | `tests/load/`. Build synthetic lobby, synchronized deadline, dropout and backpressure scenarios. Measure requests, bytes, DB lock wait and propagation. | T12. Provide results at 1 and 5 full lobbies and an evidence-based admission limit. |
| **W14** · early W03 + W04, final W12 + W13 | Maintainer and human playtesters. Run early calibration, then release rehearsals, device matrix, provider quota review and production smoke test. Update rule defaults and release evidence through reviewed changes. | T11–T13 and all release gates. Record failures and retest after fixes. |

### Worker prompt

```text
Implement HomieRun work packet <ID> from plan.md at base commit <SHA>.
Read AGENTS.md and COMMUNICATION.md. Check the issue, PR and active branch's
handoffs/<ID>.md before starting or resuming. Confirm the packet owner.
Read the rules, API contract, dependencies and assigned test IDs first.
Verify the dependencies exist. Work in your own branch and assigned paths.
Use the shared contracts. Coordinate changes to shared files with the integration owner.
Keep production data and credentials out of the work. Use synthetic fixtures.
Run the applicable checks and add regression coverage for your acceptance criteria.
Checkpoint at milestones, when blocked and before stopping. Record the code SHA,
test results, blocker and next action. Distinguish pushed work from local changes.
Return a focused PR with files changed, test commands and results, outstanding risks,
and any dependency or interface change needed by the next worker.
Report hardware, hosting or credential-dependent checks as pending until observed.
```

### Local build contract

W00 defines the scripts, keeps `npm test` noninteractive and wires the SQL test directory into `supabase test db`. Later workers add their suites to the existing discovery paths. The integration owner keeps the README in sync with these commands. Use an isolated local Supabase project and ports per concurrently running checkout. The reset command below is for the local test database only.

```sh
npm ci
npx supabase start
npx supabase db reset --local
npm run dev
```

Populate ignored `.env.local` with local public values before starting the web app. Supply an offline map fixture for CI. A second terminal runs the relevant checks.

```sh
npm run lint
npm run typecheck
npm test
npx supabase test db
npm run test:api
npm run build
npm run test:e2e
```

Use a Docker-compatible runtime for local Supabase and install the pinned Playwright browsers in CI. Fail on missing required suites once their owner lands. Run `npm run test:load` only on an explicitly configured isolated test target. Keep a production-host denylist and require an allowlisted test origin. [Supabase local development](https://supabase.com/docs/guides/local-development/cli/getting-started) · [Database testing](https://supabase.com/docs/guides/database/testing)

## Acceptance tests

Use synthetic coordinates, deterministic server time in private test helpers and separate browser contexts per guest. Production RPCs never accept a time override or forced role. For SQL distance fixtures use PostGIS projection from a known center and check the actual generated distance. Include cases just to either side of a threshold to catch unit or precision mistakes.

| ID | Scenario and expected result |
| --- | --- |
| **T01** | A guest from lobby B, a logged-out caller and a removed member attempt every operation on A. No snapshot or state mutation succeeds. Direct table reads, RPC helper calls and role inspection fail. A leader cannot read assignments early. |
| **T02** | Join by QR and manually with the same guest, reload, rotate invites, then race two guests for seat 20. Keep one membership per guest, invalidate old invites, admit only one final guest. A new guest cannot reclaim a name after start. Test a shared Wi-Fi signup burst. |
| **T03** | Reject 0 or `m` taggers, durations outside limits, a too-small final radius, stale readiness and settings changes during start. Race two valid starts. Expect one schedule and exactly `n` different taggers. Exercise 3, 10 and 20 players, including `n = m − 1`. Accept valid 2,000 m and 3,000 m radii, reject 3,001 m. Reject invalid outlines, disconnected intersections, unchanged zone area and a break below the computed minimum. |
| **T04** | While co-located during dispersal nobody scores. During round one eliminate a hider and compare snapshots, errors, revision changes and tracking replies with eligible peers given equivalent GPS quality. At 329.999 s roles remain hidden. At 330 s reveal roles and outcomes together. Also test all eliminated early and a single-round match. |
| **T05** | Verify the 3 km schedule with automatic breaks of 450, 383, 326 and 277 s. A 90 s dispersal and an extra 60 s on the first break add 120 s overall. Verify every row in the default schedule and a custom `[30,45]` schedule at the same radii. Active intervals are [30,60) and [90,135) seconds. Hold the lobby lock across a deadline and send an old-round fix. Advance using time after the lock, reject stale input and retain the transition. Skip multiple deadlines with zero clients, then reconnect. |
| **T06** | With 25 m catch range, feed two good pairs 3 s apart at 24 m, 25 m and 26 m. Qualify the first two distances only. Repeat with a duplicated fix, one reused counterpart, 6 s pair skew, 11 s old sample, 13 m accuracy, withdrawn consent and impossible coordinates. Each invalid trace yields zero catches. |
| **T07** | For radius 200 m and accuracy 5 m, readings at 195, 205 and 206 m are inside, uncertain and outside respectively. Two valid 206 m readings trigger one disqualification. Insert an uncertain reading to reset the streak. Confirm out-of-zone taggers cannot score, breaks suspend checks, and two taggers cannot double-score. Repeat near a park edge inside the circle. Verify the preview matches the server and a player outside the new zone gets two fresh checks after transition. |
| **T08** | Simulate Pocket Mode enter, accidental taps, early release, completed hold, accessible exit, Stop sharing, unavailable or revoked wake lock, silenced cues, hidden tabs and resume. Assert one watcher and one sync loop, no leaked locks, and identical sealed cues for equivalent GPS. Simulate denied permission, stale GPS, screen lock, expired token, connection drop, clock skew, out-of-order replies, leader exit and resume. Check 30 s and 31 s gaps, no-fix rounds and all-tagger outage. Verify survivor, tagger victory and incomplete outcomes. |
| **T09** | Retry start after a lost response, submit a repeated UUID with a different payload, replay an old fix after withdrawal and concurrently issue two syncs. No duplicated mutation, invalid coverage extension, state regression or leaked error detail. |
| **T10** | Advance a fully abandoned lobby, expire results, repeat cleanup and simulate a missed Cron run. Check active guest protection, deletion of inactive anonymous accounts, removal of all coordinate copies and sanitized logs. |
| **T11** | From a clean build, apply migrations twice, deep-link into the join page, verify target identifiers, headers, map loading and session recovery. Revert the frontend during a staged match and finish via the previous supported client. |
| **T12** | Run for at least 30 minutes with game turnover, staggered traffic, simultaneous starts, synchronized deadlines and one reconnect wave. Meet the budget below. Measure DB and browser costs separately. |
| **T13** | Complete the physical device protocol, including default and custom games, field-confirmed catch, shrinking boundary, disqualification and interruption recovery. |

### Field protocol

1. Use a safe open area with consent from testers. Mark known distances independently of the app. Test at least one current iPhone with Safari and one Android phone with Chrome. Record browser and OS builds, device models, connectivity and broad conditions. Also test a non-WebGL fallback. Keep only aggregate measurements and anonymized errors.
2. Before integrating the game, compare the map with Pocket Mode on both device families. Carry the unlocked phone in a pocket and check accidental touches, alerts, wake-lock state and recovery from manual lock. Record any auto-lock, overheating or lost tracking. Stand still for five minutes, walk the boundary, switch tabs, lock and unlock each phone, and switch between Wi-Fi and mobile data. Measure median and 95th-percentile intervals, reported accuracy, rejected fixes, recovery time and battery use. Check readability outdoors and accessible text for the timer, warnings, roles and outcomes. Avoid announcing every second.
3. At the default 25 m setting, run 20 known-close trials at 15 m and 20 known-far trials at 35 m. Hold each position for 15 seconds with clear starting conditions and reset evidence between trials. Swap phone roles. Repeat near the boundary at 10 m inside and 10 m outside. Separately characterize ambiguous readings at the exact threshold.
4. **Proposed pilot gates** · At least 18 of 20 close trials detected within 15 s, zero catches in the far trials, zero disqualifications in inside trials and at least 18 of 20 confirmed exits outside. Test the smallest and largest offered catch settings with comparable margins. Narrow the supported range if needed. Record the sample size alongside each result.
5. Play the full default schedule and a custom schedule with at least three participants. Use Pocket Mode through a reveal and a shrink. Walk a park perimeter and check a custom transition. Exercise the 3 km geometry with synthetic coordinates before choosing a suitable real site. Verify that nobody learns a role early, all phones agree on results, and users can reach the next zone without rushing. Record missed catches, unfair calls and unclear instructions. Repeat failed cases with the chosen settings before launch.

## Deployment and operations

### Environments and delivery

| Target | Infrastructure | Who can change it |
| --- | --- | --- |
| Local and pull request | Local Supabase, fake tile source, synthetic credentials and isolated browser contexts. | Every contributor. Fork checks use read-only repository permissions and zero hosted secrets. |
| Staging | Dedicated Supabase project, HTTPS Worker, map key, Turnstile credentials, synthetic data and consenting testers. | Maintainer-triggered workflow on a reviewed commit. |
| Production | Separate Supabase project and Worker, distinct origins, public keys and protected deployment credentials. | Maintainer promotes a staging-tested commit from `main` using a gated release workflow. |

1. **Provision** · Pick a database region near the pilot, assess latency from phones, confirm project quotas, backup retention, map licensing and spending limits. Record target project references, Worker names, allowed origins and owner. Configure guest sign-in, CAPTCHA, exposed schemas, PostGIS, Cron and monitoring. Verify these settings through a repeatable configuration check.
2. **Configure** · Public build variables are `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_MAPTILER_KEY` and `VITE_TURNSTILE_SITE_KEY`. Keep database connection credentials, Supabase management access, Cloudflare API tokens and Turnstile secret in their intended secret stores. Check the build for embedded secrets, simulator routes and cross-environment URLs. [Vite environment exposure](https://vite.dev/guide/env-and-mode)
3. **Validate pull requests** · Require review, lockfile install, lint, types, tests, SQL reset and privilege checks, API tests, production build and browser smoke checks. Pin third-party actions by full SHA. Keep arbitrary PR code outside privileged workflows. Coordinate migration ordering before merging. [GitHub Actions security](https://docs.github.com/en/actions/reference/security/secure-use)
4. **Stage** · Serialize deployments per environment. Verify project identity and migration history. Review the migration dry run, apply additive changes, verify RPCs with synthetic data, then build against staging values and deploy via pinned Wrangler. Serve `dist/` with `assets.not_found_handling = "single-page-application"`. Keep HTML revalidating and content-hashed assets cacheable. Test deep links on actual phones. [Supabase migrations](https://supabase.com/docs/guides/deployment/database-migrations) · [Cloudflare SPA routing](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/) · [Wrangler with GitHub Actions](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)
5. **Promote** · Record commit SHA, lockfile digest, rules version, migration head, smoke results and release owner. Check the same SHA passed staging. Rebuild with production public settings, verify the target again, apply compatible migrations, probe the existing client, deploy the Worker and record its version. Smoke-test via a private test lobby, then open admission. Keep the prior RPC and client bundle compatible for existing matches and cached tabs. Retire old versions only after clients drain or update.
6. **Recover** · If migration fails, halt promotion, inspect actual migration history, repair with a reviewed forward change and rerun checks. For a frontend regression restore the last tested Worker version, check asset loading and complete an existing lobby. A Worker rollback leaves database changes in place. For corruption, close admission, preserve sanitized evidence, restore into isolation and validate counts, permissions and retention before a controlled cutover. Cancel compromised matches and purge expired location material before reopening. [Worker rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) · [Supabase backups](https://supabase.com/docs/guides/platform/backups)

### Capacity and observability

The following are design targets awaiting T12. Set the maximum admitted matches in the database, serialize that check with match creation and reject excess starts with `CAPACITY_REACHED` and a retry delay. Start with one lobby until higher capacity is demonstrated.

| Measure | Pilot target or action |
| --- | --- |
| Traffic | At 3 s cadence, 20 players generate about 6.7 syncs/s, 100 generate 33.3/s. A 1,027 s default game uses about 6,850 periodic requests per full lobby plus joins, deadline refreshes and retries. Load-test synchronized bursts as well as averages. |
| Request latency | Healthy test network, p95 sync below 750 ms, p99 below 2 s, DB lock wait p95 below 100 ms. Track timeouts and server errors separately from intentional rule rejections. Target under 1% unexpected failures. |
| Shared state | p95 visible change to other foreground phones within 5 s. At reveal, target p95 within 2 s of deadline on healthy connections. Compare after clock correction. Track GPS detection latency separately. |
| Cost | Measure mean request and response bytes, map tile requests, auth signup rate, database CPU, storage and egress per match. Multiply measured cost by planned play sessions and check project limits before raising admission. [MapTiler plans](https://www.maptiler.com/cloud/pricing/) |
| Data expiry | Alert on two missed minute sweeps, nonterminal rows more than two minutes overdue or expired position rows surviving the cleanup target. Check privileged scheduler failures and job duration. |
| Incidents | Alert the designated maintainer on any confirmed data exposure, divergent results, sustained 5-minute server error rate above 1% with at least 100 requests, or sustained latency over budget. Track app version, rule version, phase and error category without personal identifiers. |

**Failure procedures**

- **GPS or map provider outage** · Show last sync age, accuracy state, text distance to boundary and time remaining. Use local geometry only for guidance. If location quality fails widely, pause admission and cancel affected matches when fairness cannot be recovered.
- **Auth or database outage** · Show reconnecting, stop making outcome claims and discard expired readings. On recovery refresh the session and state. Reconcile elapsed rounds using the same clock and gap rules. Avoid replaying a backlog of fixes.
- **Privacy or scoring defect** · Close admission using a server-controlled switch. Restrict the affected RPC immediately if it leaks data. Identify impacted versions, cancel affected matches, rotate exposed credentials where applicable, fix, rerun the failing scenario and verify cleanup before reopening.

## Release gates

Each unchecked item needs evidence in a release record. Include the exact SHA, target, owner, test date, results, known limitations and links to sanitized reports. Production readiness requires the checks below.

- [ ] **Contract** · W00 examples, versioned snapshots and rule fixtures validated. The group has reviewed the gameplay defaults and the meaning of an incomplete game.
- [ ] **Correctness** · T01–T10 pass with real local guest sessions, fresh migrations and concurrent requests. No open data leaks, duplicate outcomes or incorrect deadline transitions.
- [ ] **Deployment** · T11 passes in staging, including the prior client, rollback rehearsal, backup recovery check and admission switch. Verify target isolation.
- [ ] **Capacity** · T12 records the supported admission cap, provider headroom, measured costs and working alerts. Keep the cap at the highest demonstrated safe load.
- [ ] **Field** · T13 passes on both phone families with the offered settings. Verify Pocket Mode on physical phones with wake lock available and unavailable. Document foreground limitations, data use, supported browsers and the recovery path in the README.
- [ ] **Launch** · Maintainer verifies production HTTPS, fresh QR join, access restrictions, reveal, deletion job and operational ownership in a controlled match before enabling the pilot.
