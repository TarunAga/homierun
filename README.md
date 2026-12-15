# HomieRun

HomieRun is a concept for a browser-based game of tag played in a real-world area. Friends join the same lobby by scanning its QR code, then try to stay inside a shrinking map boundary and out of the taggers’ reach.

## How to play

1. The lobby leader sets the starting boundary on the map, chooses how many players will be taggers, and sets the catch distance and round timers.
2. Players scan the lobby QR code to join on their phones. When the game starts, it selects `n` taggers from the `m` players in the lobby. Tagger identities are revealed to the lobby after the first round ends.
3. A hiding player is marked as caught when they come within the configured distance of a tagger. A hiding player who crosses the map boundary is disqualified.
4. The boundary shrinks between rounds, leaving less room to hide. The default game has five rounds lasting 5, 4, 3, 2, and 1 minute respectively. The lobby leader can set custom round lengths.

## Lobby settings

| Setting | What it controls |
| --- | --- |
| Tagger count | How many players are selected as taggers from everyone in the lobby. |
| Round times | How long each round lasts. Defaults to 5, 4, 3, 2, and 1 minute. |
| Catch distance | The distance, in meters, within which a tagger catches a hiding player. |
| Starting boundary | The map area that players must stay within. It shrinks between rounds. |

## Project status

Concept stage. This README describes the planned game. There is no playable build yet.

See [the implementation plan](plan.md) for the tech stack, deployment setup, and contributor backlog.

## Contributing

Find a task on the [progress board](progress.md), follow the [contributor guide](CONTRIBUTING.md) and use the [handoff protocol](COMMUNICATION.md) to continue work across sessions.
