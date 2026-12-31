# Changelog

Notable project changes are recorded here. Matah follows the structure of
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and remains in the
`0.x` development series.

## [Unreleased]

## [0.4.0] - 2026-12-31

A new look, new sound, and a proper reveal after every Quiplash vote. No
configuration changes are needed.

### Added

- Each Quiplash vote now ends with its own reveal on the TV: who wrote both
  answers, who voted for which, and the points. An answer that takes every vote
  gets the "Matah!" stamp. Authors see their own result on their phone.
- Answers show up on the TV as face-down slips while the room is still writing.
- Trivia results keep the question on screen, and the scoreboard counts up from
  last place to first.
- A quiet music loop on the host screen while answers are being written.

### Changed

- The whole interface is redrawn as a card table: green felt, cream paper for
  everything players write, larger text, and one type scale that grows with the
  screen, so a 4K TV and a laptop show the same layout.
- Sound effects are rebuilt with softer voices in a single key, timed to land
  with the animations.
- Animations play when something happens and then stop. Avatars, medals and
  icons no longer move while people are reading.
- On phones the timer is a bar across the header, and waiting screens show the
  player's avatar.
- The clock turns red only when someone still has something to do.
- Matchups are played in a random order, so a reveal gives no hint about who
  wrote the next one.

### Fixed

- The scoreboard no longer runs off the bottom of a TV when there are
  highlights, and Bluff answers no longer run off the bottom of a phone.
- If the host pauses the game and leaves, the stand-in player can resume it.
  Until now nobody could.
- Removing a player also removes what they wrote from Bluff options, results and
  the best moments of the game.
- The Start button no longer counts people the host sent to the audience.
- After a server restart, a Quiplash vote that was already complete closes as soon
  as everyone is back instead of running out the clock.
- Ending a Quiplash game mid-round keeps the points already shown on the TV, and
  someone leaving after a reveal no longer changes them.
- Reactions reach the TV on the final screen too, and stay visible when the
  device asks for reduced motion.
- Phones that come back after everyone was offline no longer show the previous
  round's prompts.

### Security

- A socket that floods the server with messages that ask for no reply is now
  disconnected; those were not counted by any limit.
- Reactions are sent to the host screen only instead of to every phone.

## [0.3.2] - 2026-12-25

A small layout fix for phones. No configuration changes are needed.

### Fixed

- The sound and language buttons scroll with the page instead of covering the
  player's name on a small phone.

## [0.3.1] - 2026-12-25

Closes two ways a single client could exhaust the server's memory, and fixes
reconnecting, the TV and phone screens, and wording in many languages. Updating
is recommended for every public server; no configuration changes are needed.

### Security

- One request could open thousands of Socket.IO sockets on a single connection,
  past every connection limit, until the server ran out of memory. A connection
  now carries exactly one socket and a second one closes it.
- A client that kept its connection alive without ever reading had every
  broadcast queued for it without bound. Such a connection is now dropped.
- A player who was kicked, or whose session was taken over, while briefly
  offline no longer keeps receiving the room's updates after reconnecting.
- A Redis server that does not support `AUTH` quotes the password in its error
  message; that text no longer reaches the log.
- Updated every dependency with an open advisory.

### Fixed

- After a server restart, the first phone to reconnect no longer ends the
  round for everyone who is still on the way back.
- A player who joins after the host has left for good becomes the stand-in
  controller instead of leaving a room nobody can move on.
- Quiplash moves on when the only player who still had to vote drops out.
- Removing a player while the game is paused no longer restarts a timer behind
  the pause.
- A room closed for inactivity sends its open screens back to the home page
  instead of leaving them with buttons that do nothing.
- Names and answers made only of blank characters are refused.
- When a content pool runs low, unused prompts are all played before any is
  repeated.
- The two answers of a Quiplash matchup stand side by side on the TV again; the
  second one used to drop to a new row, often off the screen.
- Long unbroken text wraps instead of pushing answers off the screen.
- The lobby, Bluff reveal, round results and scoreboard fit a 720p TV with a
  full room, or come much closer to it, and the results of a big room stay up
  longer. The Start and Play again buttons are in view.
- The lobby shows the address to open for phones that cannot scan the QR code.
- A refused join shows its message next to the button instead of below the
  screen, and phones say so when the host screen has left the lobby.
- Reloading during a game no longer flashes the home page, where one tap could
  open a second room. A phone that comes back after a long lock reconnects by
  itself, and stays awake during a game.
- A lie typed but not sent in Bluff is submitted when the clock runs out, like
  Quiplash answers, and a player who never picked is no longer told they were
  fooled.
- Leave, sound and language stay reachable while the game is paused, and unsaved
  custom prompts survive switching modes.
- Tied players share a place, on the scoreboard and in the shared summary.
- The audience is only promised a vote in Quiplash, the mode that has one.
- Sounds from before the first tap no longer all play at once on that tap.
- Corrected wording in Turkish, German, Spanish, Dutch, Russian, Hindi, Chinese,
  Japanese and Korean.
- The trivia question about the number of continents is gone, since the right
  answer depends on where you went to school. Wording fixes in the German, Dutch
  and Arabic prompts.

### Changed

- A dropped connection is replayed for 30 seconds instead of 120, which lowers
  memory use; after that the client rejoins with its session as before.

## [0.3.0] - 2026-10-22

Security hardening of room admission and Quiplash voting, plus the fixes
gathered since 0.2.1.

**Upgrading:** production now refuses to start unless
`MATAH_TRUST_PROXY_HOPS` is set. `render.yaml` already sets it to `1`; on
any other host set it to the number of reverse proxies in front of the server,
or `0` when clients connect directly.

### Fixed

- A player who tries to join a room that is full keeps the seat they already
  hold instead of being removed from their own room.
- A built-in trivia question that the host also wrote in a custom pack is no
  longer asked twice in one game.
- Hindi and Japanese answers that differ by a vowel sign or a voicing mark
  (ガス and カス) are no longer treated as the same answer in Bluff and in
  custom packs.
- Quiplash no longer holds voting open for a player who reconnected after the
  round began and was never given an answer to write.
- A vote acknowledged late no longer marks the next Quiplash matchup as voted.
- The Quiplash results screen says "1 vote" for a single vote.
- A malformed `MATAH_REDIS_URL` is refused without printing its password, and a
  badly percent-encoded username or password now stops the boot instead of
  silently failing every save.
- A snapshot that could not be read at startup is no longer replaced by an empty
  one on shutdown, so it stays recoverable.
- When the host and every player drop at once, the first player to reconnect
  after the 10-second failover window now becomes the stand-in controller
  instead of leaving nobody able to advance the room.
- A refused game start no longer seats spectators.
- Quiplash holds the results screen for up to three rounds of results time when
  fewer than three players are online, instead of starting rounds one player
  can farm, and ends to the scoreboard if nobody comes back.
- Identical Bluff lies split one fool's points between their authors instead of
  paying each author the full amount, and a merged lie's points are now split
  without losing or creating a point.
- A phone that reloads on the Bluff results screen gets its own pick back and
  sees the right verdict instead of a false one.
- A dropped connection while rejoining no longer shows the unreachable screen;
  the client waits for socket.io to reconnect.
- `GET /index.html` serves the page with the public origin filled in, like `/`.
- A forwarded-for header with fewer addresses than trusted proxies no longer
  lets a client choose its own rate-limit identity.
- Kicking or expiring a player during a pause can finish the phase, but the new
  phase stays paused instead of starting its clock.
- The player screen no longer shows the danger timer or attempts a draft
  auto-submit while the host has the game paused.
- The confirm dialog keeps Tab inside it after a click on its text, and returns
  focus to whatever opened it.

### Added

- Room codes are five letters instead of four, 24 times harder to guess by
  enumeration. Codes from a snapshot or saved session made before the change
  still restore and rejoin.
- An explicit `MATAH_TRUST_PROXY_HOPS=1` in `render.yaml`.
- Stale `*.tmp` files left by a killed snapshot write are removed at boot.
- The host screen keeps the display awake (Screen Wake Lock) where the browser
  supports it.
- `GET /stats` reports refused connections, rate-limited actions, handler errors
  and failed snapshot saves since boot.
- With a snapshot store configured, a server restart shows players in a room a notice once the game is saved, and their phones reconnect on their own. Gameplay actions arriving during shutdown are refused with `server_busy` so the saved state is final.

### Changed

- `tsx` and `socket.io-client` are declared as root dev dependencies; the root
  scripts and tests already imported them.
- The README Docker example sets `MATAH_TRUST_PROXY_HOPS=0`, since it runs
  without a reverse proxy.
- Answer comparison lowercases the same way on every machine, so a browser set
  to Turkish no longer disagrees with the server about the letter "I".
- Unused interface strings were removed from all 14 languages.

### Security

- The Docker image's application files are owned by root and are read-only to
  the runtime user, so a compromised process cannot rewrite the code it runs.
- A `room:join` with an empty or invalid name no longer spends the target
  room's shared join budget, so one client can no longer lock a room by
  flooding it with malformed joins. A new per-room, per-address limit
  (`MATAH_RL_JOIN_ROOM_IP`, default 30 per minute) stops one source from
  draining that budget with valid joins.
- Quiplash audience votes count together as one bloc worth at most half the
  seated players' votes (or one vote when no seated player voted), so a crowd
  of anonymous spectators can no longer decide a matchup. Vote counts on screen
  are unchanged.
- `MATAH_TRUST_PROXY_HOPS` is now required in production; the server refuses
  to start without it instead of assuming one proxy.
- A Redis peer can no longer make a snapshot read buffer without bound or hold
  it open by trickling bytes.
- The Docker base image and the CI Redis service image are pinned by digest.
- `ip-address`, used by the rate limiter, is updated to 10.7.4 so a long IPv6
  zone identifier can no longer stall the process
  ([GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5)).

## [0.2.1] - 2026-10-13

### Fixed

- The bluff and trivia answer buttons announced a label ("Option B: Blue")
  that did not contain the text on screen, which the accessibility audit
  flagged. The button name now comes from the visible letter and answer.

### Security

- The `engine.io` dependency is updated to 6.6.11, fixing a high-severity
  Socket.IO denial-of-service advisory
  ([GHSA-2gc4-cqfq-p2gv](https://github.com/advisories/GHSA-2gc4-cqfq-p2gv))
  that affected 0.2.0.
- `express` is updated to 5.3.0, which brings `proxy-addr` 2.0.8
  ([GHSA-jqcg-44mw-7w3h](https://github.com/advisories/GHSA-jqcg-44mw-7w3h)).
  The server's `trust proxy` setting is a hop count, which does not reach the
  affected code path, but the production audit flagged the package.

## [0.2.0] - 2026-09-29

Bluff, pause and resume, restart persistence, session standings and custom
content packs, plus a much wider set of limits and ceilings for running on a
shared address.

### Added

- Private resume-token sessions with explicit replacement of stale sockets.
- Unit and integration test entry points alongside the multiplayer smoke suite.
- Production deployment, security, contribution, and rollback documentation.
- Non-root multi-stage Docker image with an application health check.
- Live vote tally on the host screen during Quiplash voting.
- A styled, accessible confirmation dialog for ending a game or leaving a
  room, replacing the browser's native confirm prompt.
- Configurable rate limits (`MATAH_RL_*` environment variables) for
  connections, gameplay actions, room creation, joins, and rejoins.
- Ceilings on what can accumulate rather than how fast it arrives: live
  Socket.IO sessions overall (`MATAH_RL_MAX_CONNECTIONS`), one address's share
  of them (`MATAH_RL_CONNECTIONS_PER_IP`), and rooms one address holds at once
  (`MATAH_RL_ROOMS_PER_IP`).
- 27 new interface strings across all 14 languages, including reaction and
  timer labels for screen readers.
- **Bluff**, a third game mode: write a believable fake answer to a trivia
  question, then find the real one among everyone's lies. It reuses the
  trivia pool, so it works in all 14 languages.
- **Pause and resume** for the host, and for a stand-in controller. The clock
  freezes, phones show a paused overlay, and no pause counts against trivia
  answer speed.
- **Games survive a restart** when `MATAH_REDIS_URL` or `MATAH_SNAPSHOT_FILE`
  is set: rooms are snapshotted on shutdown and every few seconds, and
  players resume with the session they already had after a deploy or a
  crash.
- **Session standings**: totals and wins across every game played in a room,
  shown from the second game on.
- **End-of-game highlights**, with the most-voted answers or the most
  convincing lies, and a **share button** that sends a text recap to the
  phone's share sheet or the clipboard.
- **Custom Quiplash prompt packs**: the host pastes up to 30 prompts, played
  before the built-in ones.
- The host can move players between seats and the audience in the lobby.
- Quiplash results show who voted for each answer.
- 12 more trivia questions and 12 more Quiplash prompts in every language
  (32 questions and 40 prompts each).
- **Custom trivia packs** for Trivia and Bluff: the host loads up to 12
  questions of their own, one per line as
  `question | right answer | wrong | wrong | wrong` (a row pasted from a
  spreadsheet works too), played before the built-in ones. The editor names
  the first unusable line and holds Save back until it is fixed, using the same
  checker as the server. Answers made only of symbols (an infinity sign, a
  comparison) are kept distinct from one another, in the editor and in Bluff.
  Packs survive a restart.
- `MATAH_TRUST_PROXY_HOPS` says how many proxies sit in front of the server
  (default `1`, as before; `0` for clients that connect directly), so the
  per-address limits no longer assume one particular hosting layout. A value
  that is not a whole number from 0 to 10 stops the boot.
- `GET /stats`, off unless `MATAH_STATS_TOKEN` is set: room, player and
  connection counts, memory and the last snapshot time behind a bearer token,
  with no room code, name or address in the response.

### Changed

- **Quiplash scoring is fairer.** The point pool now scales with how many
  answers in a matchup are real, and every submitted answer earns a flat
  bonus regardless of how the vote goes — being paired with someone who ran
  out the clock no longer outscores winning a genuine head-to-head.
- **During Quiplash the host screen shows how many players have answered**
  rather than ticking each one off by name, which is what kept answer
  authorship inferable while the room was still voting. Trivia is unchanged.
- **A game now ends to the scoreboard if the room drops below three players
  mid-round**, instead of continuing with a matchup nobody present can vote
  on.
- Quiplash prompts can repeat within a game, but are kept away from any player
  who has already written for that prompt whenever the pool allows it.
- Reconnecting no longer restarts the screen: a dropped connection now
  resumes in place, with a pending vote, an in-progress answer, and the
  host's game settings intact.
- Control authority is now capability-based. The player who takes over after
  the host disconnects can run the game, but cannot kick — that stays
  reserved to the connected host.
- Production now runs the compiled server instead of executing TypeScript at
  runtime.
- Phase timing uses server deadlines, reducing repeated full-state broadcasts.
- Render installs from the lockfile and restricts Socket.IO to the public
  deployment origin.
- **Per-address limits are sized for a carrier NAT, not one household.** An
  IPv4 address can front hundreds of mobile subscribers, and after a network
  blip they all reconnect at once; the connection, action, create and rejoin
  budgets were sized for eight phones at one table. They are wider now because
  the new session and room ceilings, not the rates, are what bound abuse.
  `room:join` is the exception and stays where it was: a wrong room code is
  charged to that window and nowhere else.
- The minimum supported Node.js is now 24.15 (or 26 and up), and the Docker
  image builds and runs on the same 24.x line as CI and the Render blueprint
  instead of 25.
- Accessibility: contrast, touch target sizing, avatar grid layout on narrow
  screens, and a visible focus ring on the language selector.

### Fixed

- Rejoining your own full room no longer demotes you to the audience.
- Late joiners are seated as players — not left spectating indefinitely — on
  the next game start, rematch, or restart.
- A reconnecting voter's vote buttons now reflect whether their vote already
  landed, instead of failing every tap until the round moved on.
- A rejoin failure while in a room now shows a notice with a retry, instead
  of leaving the player on frozen pre-disconnect state.
- The confirmation dialog no longer pulls focus back to "Yes" every time the
  countdown ticks, which made Enter confirm an action the host had tabbed
  away from.
- The trivia result sound plays once per question instead of again on every
  room update during the results screen.
- The lobby's start button counts only connected players, matching the
  server, instead of offering a start that is always refused.
- A Quiplash round with a single connected player closes as soon as they
  answer rather than always running out the clock.
- The browser accessibility audit waits for entrance animations to finish,
  instead of reporting half-faded text as a contrast failure.
- Names, answers and custom prompts keep a zero-width joiner or non-joiner
  that sits between two characters it can join. Stripping every formatting
  character split emoji sequences apart (👩‍💻 became 👩💻, 🏳️‍🌈 became 🏳️🌈) and
  removed the half-space Persian words need. Every other invisible or
  directional character, and a joiner with nothing to join, is still removed.
- A damaged resume hash in a restored snapshot no longer makes rejoin fail for
  every player in that room; the entry is skipped and only its owner loses the
  session.
- The social preview image listed only Quiplash and Trivia; it now shows Bluff
  too.
- The session score beside a player's name in the lobby, shown from the second
  game on, was too faint against its background (4.2:1, where 4.5:1 is the
  minimum); it now has room to spare. The browser accessibility audit had
  never looked at the lobby in that state and now does.

### Security

- Reconnect authorization is separated from public player identifiers.
- Voting payloads no longer expose answer authors before results.
- Server-side origin, payload, room, and action validation has been tightened.
- Resume tokens remain strictly single-use, with no grace window after
  rotation, closing off a possible replay window that was considered and
  rejected during this work.
- `kick` is scoped to the connected host only, even after control authority
  fails over to an elected player controller.
- Per-address limits now key on a normalized identity — IPv4-mapped addresses
  fold to their dotted form, IPv6 addresses to their /56 network — so a client
  rotating source addresses inside its own prefix can no longer buy itself a
  fresh budget on every connection.
- Rate limits are backed by ceilings on what can accumulate: the live sessions
  the server admits, each address's share of them, and the rooms one address
  holds. None of these could be expressed as a rate, and without them a client
  staying inside every published rate could still exhaust memory or the room
  registry — or, with only a global ceiling, take every remaining session slot
  by itself and leave everyone else unable to connect.
- Quiplash shuffles each matchup's answers and each round's pairing, so that
  neither the order answers are displayed in nor a matchup's position in the
  round leaks who wrote what while voting is open.
- The Redis reply parser refuses a length that is not a whole number or that
  announces more than 128 MiB, instead of buffering for as long as the peer
  keeps sending, and a TLS connection to a bare IP address no longer sends an
  SNI name (RFC 6066).
- Quiplash no longer broadcasts per-player answer and vote flags while a round
  is being written or judged. Whoever has not answered is the author of the
  canned quip on screen, and the players yet to vote on a matchup are the two
  who wrote it, so the room now receives aggregate counts instead.

## [0.1.0] - 2026-06-26

### Added

- Initial public version with Quiplash and Trivia modes.
- Real-time host/player flows, audience voting, reconnect support, and 14
  interface/content languages.
- Render, Docker, and GitHub Actions configurations.

[Unreleased]: https://github.com/IACBI/matah/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/IACBI/matah/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/IACBI/matah/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/IACBI/matah/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/IACBI/matah/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/IACBI/matah/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/IACBI/matah/compare/ec2fcf5cde7ea624025e6f3f7d0936d545d39b09...v0.2.0
[0.1.0]: https://github.com/IACBI/matah/tree/ec2fcf5cde7ea624025e6f3f7d0936d545d39b09
