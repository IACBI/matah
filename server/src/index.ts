import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import compression from "compression";
import helmet from "helmet";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { Server } from "socket.io";
import type {
  ApiResult,
  ClientToServerEvents,
  GameType,
  Language,
  ServerToClientEvents,
} from "../../shared/src/index.js";
import {
  AVATARS,
  DEFAULT_AVATAR,
  GAME_TYPES,
  LANGUAGES,
  MAX_ANSWER_LEN,
  MAX_LIE_LEN,
  MAX_NAME_LEN,
  REACTIONS,
  ROOM_CODE_LENGTH,
} from "../../shared/src/index.js";
import { storeFromEnv } from "./persistence.js";
import {
  BoundedRateLimiter,
  BoundedWindowRateLimiter,
  TokenBucket,
} from "./rateLimiter.js";
import { Room, type RoomSnapshot } from "./room.js";
import {
  bearerMatches,
  digestSecret,
  forwardedClient,
  safeIdentifier,
  sanitizeUserText,
} from "./util.js";

const PORT = Number(process.env.PORT ?? 3001);
const isProd = process.env.NODE_ENV === "production";
const allowedOrigins = [
  process.env.PUBLIC_ORIGIN ?? "",
  ...(process.env.ALLOWED_ORIGINS ?? "").split(","),
]
  .map((origin) => origin.trim())
  .filter((origin, index, all) => Boolean(origin) && all.indexOf(origin) === index);

if (isProd && allowedOrigins.length === 0) {
  throw new Error("PUBLIC_ORIGIN must contain an explicit production origin");
}

// Fail at boot rather than at the first handshake: an origin with a trailing
// slash, a missing scheme, or a stray path silently rejects every client,
// which looks like a networking fault rather than a typo.
for (const origin of allowedOrigins) {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`Not a valid origin: ${origin}`);
  }
  if (parsed.origin !== origin) {
    throw new Error(
      `Origins must have no path, query, or trailing slash: ${origin} (expected ${parsed.origin})`
    );
  }
  if (isProd && parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1") {
    throw new Error(`Production origins must use https: ${origin}`);
  }
}

// How many proxies sit between the internet and this process, each appending
// the address it saw to X-Forwarded-For. One is right for Render and most
// platforms; 0 means the process faces clients directly, where the header is
// theirs to forge and must be ignored. A wrong value fails silently — every
// visitor behind one edge address, or a forgeable identity — so a missing or
// malformed one stops the boot instead of falling back. Production has no
// default for the same reason: the right count depends on the deployment.
const TRUSTED_PROXY_HOPS = (() => {
  const raw = process.env.MATAH_TRUST_PROXY_HOPS?.trim();
  if (!raw) {
    if (isProd) {
      throw new Error(
        "MATAH_TRUST_PROXY_HOPS must be set in production: 1 behind one reverse proxy, 0 when clients connect directly"
      );
    }
    return 1;
  }
  const hops = Number(raw);
  if (!Number.isInteger(hops) || hops < 0 || hops > 10) {
    throw new Error("MATAH_TRUST_PROXY_HOPS must be a whole number from 0 to 10");
  }
  return hops;
})();

/** Read a rate-limit tunable from the environment, falling back to the default. */
function limit(name: string, fallback: number): number {
  const raw = Number(process.env[`MATAH_RL_${name}`]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

// These are sized for a shared address, not a single user. One IPv4 address
// can be an entire carrier NAT — mobile operators put hundreds of subscribers
// behind one — and after a network blip all of them come back at once running
// socket.io's retry ladder. (IPv6 folds to a /56, which really is one
// household; a budget has to suit the worse case.) What keeps these from also
// being a botnet's budget is that rate is no longer the only brake: the
// session and room ceilings below bound what one address can hold however
// fast it asks, which is what a rate limit could never express.
const connectionLimiter = new BoundedRateLimiter(
  limit("CONN_BURST", 120),
  limit("CONN_REFILL", 8),
  10_000,
  10 * 60_000
);
const actionLimiter = new BoundedRateLimiter(
  limit("ACTION_BURST", 400),
  limit("ACTION_REFILL", 100),
  10_000,
  10 * 60_000
);
const roomCreateLimiter = new BoundedWindowRateLimiter(
  limit("CREATE", 30),
  10 * 60_000,
  10_000
);
// Left where it is while the rest were widened for carrier NAT: a wrong room
// code is charged to this window and nothing else, so it is the only thing
// standing between an anonymous client and enumerating live rooms.
const roomJoinLimiter = new BoundedWindowRateLimiter(
  limit("JOIN", 60),
  60_000,
  10_000
);
// Abuse means flooding one room, not one address — scoping these per room
// punishes the attacker instead of everyone behind the same router. Charged
// only once a join has passed validation and the per-source limit below: a
// malformed join must not spend the budget every legitimate player shares.
const roomJoinRoomLimiter = new BoundedWindowRateLimiter(
  limit("JOIN_ROOM", 40),
  60_000,
  10_000
);
// Keyed by room and source together, so one client cycling valid joins runs
// out of its own share before it can drain the room-wide budget above.
const roomJoinIpLimiter = new BoundedWindowRateLimiter(
  limit("JOIN_ROOM_IP", 30),
  60_000,
  10_000
);
// Every successful rejoin fans a full room state out to up to 29 members, so
// it needs its own ceiling rather than only the generic per-socket bucket.
const rejoinLimiter = new BoundedWindowRateLimiter(
  limit("REJOIN", 120),
  60_000,
  10_000
);
const reactionRoomLimiter = new BoundedRateLimiter(20, 20, 1_000, 10 * 60_000);

// Those buckets meter how fast connections *arrive*; none of them limits how
// many *accumulate*. A session that answers engine.io's pings is never
// reclaimed by anything, so one address at the sanctioned rate piles up idle
// sockets by the thousand until the single process hosting every room runs out
// of heap and takes all of them down with it. Arrival rate cannot express that
// ceiling, so state it directly. It has to sit above what a full registry of
// seated games implies — MAX_ROOMS rooms of 8 players and a host, 4,500 — or
// the app would refuse the capacity it advertises, and far enough below the
// process's heap that reaching it is a shrug rather than a crash. A full
// audience in every room as well would need 14,500; that is refused on purpose.
const MAX_LIVE_CONNECTIONS = limit("MAX_CONNECTIONS", 5_000);
// A global ceiling alone keeps the process alive without keeping it useful:
// one client can reach it by itself and every new player anywhere is turned
// away, which is a cheaper denial than the crash it prevents. This is each
// address's share of it. A household needs a socket per phone plus the TV, and
// briefly more while socket.io's retry ladder overlaps old and new sessions.
// The map holds one entry per address with a live session, so the count of
// live sessions bounds it.
const MAX_CONNECTIONS_PER_IP = limit("CONNECTIONS_PER_IP", 250);
const liveConnections = new Map<string, number>();

/** The part of an engine.io session used here; engine.io is a transitive dep. */
type EngineSession = {
  request: IncomingMessage;
  /** Packets waiting for the client to read the ones before them. */
  writeBuffer: { readonly length: number };
  close(discard?: boolean): void;
  once(event: "close", listener: () => void): unknown;
};
const engineSessions = new Set<EngineSession>();

/**
 * How many unread packets a session may pile up before it is dropped. A client
 * can keep the heartbeat alive while never reading, and nothing in engine.io
 * bounds what it then queues. Real clients drain in milliseconds and a sleeping
 * phone hits the ping timeout long before a busy room sends this many.
 */
const MAX_QUEUED_PACKETS = 256;
const STALL_CHECK_MS = 5_000;

function dropStalledSessions(): void {
  for (const session of engineSessions) {
    if (session.writeBuffer.length > MAX_QUEUED_PACKETS) session.close(true);
  }
}

/**
 * Collapse a peer address to the identity the per-IP limiters key on:
 * IPv4-mapped IPv6 folds to its dotted IPv4 form and native IPv6 truncates to
 * its /56 network. An IPv6 client owns every address in its delegated prefix
 * and may source each connection from a different one — SLAAC privacy
 * extensions do precisely that on their own — so keying on the address as
 * received hands every connection a brand-new budget and voids every
 * ceiling above. This is express-rate-limit's own default key, reused so the
 * HTTP and socket layers agree on what counts as one client.
 */
function limiterKey(address: string): string {
  return ipKeyGenerator(address);
}

function clientAddress(request: IncomingMessage): string {
  // Counted from the right so a client-supplied leading X-Forwarded-For value
  // cannot rotate rate-limit identities when the edge appends the real address.
  return limiterKey(
    forwardedClient(
      isProd ? request.headers["x-forwarded-for"] : undefined,
      TRUSTED_PROXY_HOPS,
      request.socket.remoteAddress
    )
  );
}

function originAllowed(origin: string | undefined): boolean {
  return !isProd || (typeof origin === "string" && allowedOrigins.includes(origin));
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", TRUSTED_PROXY_HOPS);
app.use(
  // Applied in every environment: outside production this app serves only
  // /health, because the UI comes from Vite's own dev server on a separate
  // origin that this middleware never sees. Disabling the policy in dev
  // therefore protects nothing and leaves the header untested until release.
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", "data:"],
      },
    },
  })
);
app.use(compression());
app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
    // Fingerprinted bundles are immutable and cached for a year, and one page
    // load pulls a dozen of them. Counting them against the API budget means a
    // handful of clients sharing an address — a room full of phones behind one
    // NAT, which is the whole premise of this game — spend it on files they
    // will never request again. Unknown /assets/ paths still 404 below, so the
    // exemption cannot be turned into an unmetered source of anything.
    skip: (request) => request.path.startsWith("/assets/"),
  })
);
app.get("/health", (_req, res) => res.json({ ok: true }));

// Operator statistics, off unless a token is configured. Counts only: no room
// code, name or address ever appears, so a leaked token exposes load and not
// people. The route sits behind the HTTP rate limiter above, which bounds
// guessing; the length floor makes guessing pointless.
const statsDigest = (() => {
  const token = process.env.MATAH_STATS_TOKEN?.trim();
  if (!token) return null;
  if (token.length < 24) throw new Error("MATAH_STATS_TOKEN must be at least 24 characters");
  return digestSecret(token);
})();

if (statsDigest) {
  app.get("/stats", (request, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!bearerMatches(request.headers.authorization, statsDigest)) {
      res.status(401).setHeader("WWW-Authenticate", "Bearer").json({ error: "unauthorized" });
      return;
    }
    res.json(collectStats());
  });
}

const httpServer = createServer(app);
const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  cors: { origin: isProd ? allowedOrigins : true },
  allowRequest: (request, callback) => {
    if (!originAllowed(request.headers.origin)) {
      callback("origin_not_allowed", false);
      return;
    }
    // Refused before engine.io allocates the socket. Sessions that already
    // exist are untouched — their polls and upgrades carry a sid and never
    // reach this hook — so running games keep playing while new load is shed.
    if (io.engine.clientsCount >= MAX_LIVE_CONNECTIONS) {
      counters.refusedBusy += 1;
      callback("server_busy", false);
      return;
    }
    const address = clientAddress(request);
    if ((liveConnections.get(address) ?? 0) >= MAX_CONNECTIONS_PER_IP) {
      counters.refusedRateLimited += 1;
      callback("rate_limited", false);
      return;
    }
    if (!connectionLimiter.take(address)) {
      counters.refusedRateLimited += 1;
      callback("rate_limited", false);
      return;
    }
    callback(null, true);
  },
  // Sized for the largest legitimate frame, a full custom trivia pack:
  // MAX_CUSTOM_QUESTIONS x (MAX_QUESTION_LEN + 4 x MAX_OPTION_LEN) code points at
  // up to 4 bytes each, 13,464 bytes measured with JSON (a prompt pack is
  // smaller). Nothing more: every other event fits in a few hundred bytes.
  maxHttpBufferSize: 16_384,
  pingTimeout: 20_000,
  // The adapter keeps every broadcast in memory for this long in case someone
  // needs it replayed, and each one is a whole room state. Recovery only has to
  // cover a network blip; anything longer reattaches with the resume token.
  connectionStateRecovery: {
    maxDisconnectionDuration: 30_000,
    skipMiddlewares: false,
  },
});

// One Socket.IO session per connection. Every ceiling above counts engine.io
// sessions, but a single one may carry any number of CONNECT packets, and
// socket.io only notices the duplicates after building a socket for each: a
// 15 kB request used to buy thousands of them. The browser client never opens a
// second session on a live connection, so a repeat closes it.
const claimedConnections = new WeakSet<object>();
io.use((socket, next) => {
  if (claimedConnections.has(socket.conn)) {
    socket.conn.close();
    next(new Error("already_connected"));
    return;
  }
  claimedConnections.add(socket.conn);
  next();
});

// Counted at the engine.io layer rather than in io.on("connection"): a
// handshake that never sends a CONNECT frame still holds a socket, an fd and
// its timers for the 45 s socket.io gives it, and must still cost its address
// something.
io.engine.on("connection", (socket: EngineSession) => {
  const address = clientAddress(socket.request);
  liveConnections.set(address, (liveConnections.get(address) ?? 0) + 1);
  engineSessions.add(socket);
  socket.once("close", () => {
    engineSessions.delete(socket);
    const left = (liveConnections.get(address) ?? 1) - 1;
    if (left > 0) liveConnections.set(address, left);
    else liveConnections.delete(address);
  });
});

const rooms = new Map<string, Room>();
const MAX_ROOMS = 500;
// MAX_ROOMS is a global quota, but creation is throttled per address only: one
// patient client can take every slot and keep it, since a connected socket plus
// any accepted event before the idle timeout defeats every reclamation path.
// Every other user then gets server_busy until a restart that destroys all the
// legitimate games. Cap how many live rooms one address may own at once.
const MAX_ROOMS_PER_IP = limit("ROOMS_PER_IP", 20);
/** Room code -> the address that created it, plus the live tally per address. */
const roomOwners = new Map<string, string>();
const roomsPerIp = new Map<string, number>();
const IDLE_MS = 30 * 60_000;
/** Everyone has dropped and nothing has happened since — reclaim sooner. */
const ABANDONED_IDLE_MS = 5 * 60_000;
const SWEEP_MS = 5 * 60_000;
const VACANT_RECHECK_MS = 125_000;

/** Test/diagnostic hook; room membership details remain private. */
export function activeRoomCount(): number {
  return rooms.size;
}

/** Bumped on every broadcast and removal, so an unchanged registry is not re-saved. */
let registryVersion = 0;

/** Wall-clock time of the last snapshot that reached the store, if any. */
let lastSnapshotAt: number | null = null;

/**
 * Refusals and failures since boot, for /stats. Without them a flood that is
 * being shed, or a store that has stopped saving, looks like a quiet server.
 */
const counters = {
  refusedBusy: 0,
  refusedRateLimited: 0,
  actionsRateLimited: 0,
  serverErrors: 0,
  snapshotSaveFailures: 0,
};

/** What /stats reports: load and capacity, never anything about who is playing. */
function collectStats() {
  let inLobby = 0;
  let players = 0;
  for (const room of rooms.values()) {
    if (room.inLobby()) inLobby += 1;
    players += room.realPlayers.filter((player) => player.connected).length;
    players += room.audiencePlayers.filter((player) => player.connected).length;
  }
  const megabytes = (bytes: number) => Math.round(bytes / 1_048_576);
  const memory = process.memoryUsage();
  return {
    uptimeSeconds: Math.round(process.uptime()),
    rooms: { total: rooms.size, inLobby, inGame: rooms.size - inLobby, limit: MAX_ROOMS },
    players,
    connections: {
      sockets: io.engine.clientsCount,
      addresses: liveConnections.size,
      limit: MAX_LIVE_CONNECTIONS,
    },
    memoryMb: { rss: megabytes(memory.rss), heapUsed: megabytes(memory.heapUsed) },
    refused: {
      connectionsBusy: counters.refusedBusy,
      connectionsRateLimited: counters.refusedRateLimited,
      actionsRateLimited: counters.actionsRateLimited,
    },
    errors: { handlers: counters.serverErrors, snapshotSaves: counters.snapshotSaveFailures },
    persistence: {
      enabled: snapshotStore !== null,
      lastSavedAt: lastSnapshotAt === null ? null : new Date(lastSnapshotAt).toISOString(),
    },
  };
}

/** The socket fan-out a room broadcasts through. */
function roomHooks(code: string) {
  return {
    broadcast: (state: Parameters<ServerToClientEvents["room:state"]>[0]) => {
      registryVersion += 1;
      io.to(code).emit("room:state", state);
    },
    sendAssignment: (
      socketId: string,
      assignment: Parameters<ServerToClientEvents["player:assignment"]>[0]
    ) => io.to(socketId).emit("player:assignment", assignment),
  };
}

function trackOwner(code: string, owner: string): void {
  roomOwners.set(code, owner);
  roomsPerIp.set(owner, (roomsPerIp.get(owner) ?? 0) + 1);
}

/** The only way out of the registry, so the per-owner tally cannot drift. */
function removeRoom(code: string): void {
  const room = rooms.get(code);
  if (!room) return;
  room.dispose();
  rooms.delete(code);
  registryVersion += 1;
  const owner = roomOwners.get(code);
  roomOwners.delete(code);
  if (owner === undefined) return;
  const left = (roomsPerIp.get(owner) ?? 1) - 1;
  if (left > 0) roomsPerIp.set(owner, left);
  else roomsPerIp.delete(owner);
}

/** Reclaim rooms nobody has played in for a while; runs on a timer. */
export function sweepIdleRooms(): void {
  for (const [code, room] of rooms) {
    if (!room.isStale(IDLE_MS, ABANDONED_IDLE_MS)) continue;
    // A forgotten room can still have screens open on it; without a word they
    // would sit there with buttons that no longer do anything.
    io.to(code).emit("room:closed");
    io.in(code).socketsLeave(code);
    removeRoom(code);
  }
}

/** Drop a room the moment its last member is gone. */
function deleteIfVacant(room: Room): void {
  if (rooms.get(room.code) === room && room.isVacant()) removeRoom(room.code);
}

let sweepHandle: NodeJS.Timeout | null = null;
let stallHandle: NodeJS.Timeout | null = null;

function makeRoomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  let code: string;
  do {
    code = Array.from(
      { length: ROOM_CODE_LENGTH },
      () => alphabet[randomInt(alphabet.length)]
    ).join("");
  } while (rooms.has(code));
  return code;
}

function normalizeCode(raw: unknown): string {
  return typeof raw === "string"
    ? raw.toUpperCase().replace(/[^A-Z]/g, "").slice(0, ROOM_CODE_LENGTH)
    : "";
}

io.on("connection", (socket) => {
  let joinedCode: string | null = null;
  const socketBucket = new TokenBucket(20, 10);
  const reactionBucket = new TokenBucket(3, 3);
  // The buckets above only see known events that ask for a reply. This one counts
  // every message, and is far above anything the client sends.
  const messageBucket = new TokenBucket(200, 50);
  socket.use((_event, next) => {
    if (messageBucket.take()) next();
    else socket.disconnect(true);
  });
  const ip = clientAddress(socket.request);

  if (socket.recovered) {
    for (const code of [...socket.rooms]) {
      if (code === socket.id) continue;
      const room = rooms.get(code);
      const playerId = room?.recoverSocket(socket.id);
      if (room && playerId) {
        joinedCode = code;
        room.emit();
        room.resendAssignment(playerId);
      } else {
        // Kicked, replaced or closed while offline: socketsLeave() could not
        // reach this socket then, so recovery has just put it back.
        socket.leave(code);
      }
    }
  }

  const guard = <T>(
    callback: (result: ApiResult<T>) => void,
    eventName: string,
    action: () => ApiResult<T>,
    cost = 1
  ): void => {
    if (typeof callback !== "function") return;
    if (draining) {
      callback({ ok: false, error: "server_busy" });
      return;
    }
    if (!socketBucket.take(cost) || !actionLimiter.take(ip, cost)) {
      counters.actionsRateLimited += 1;
      callback({ ok: false, error: "rate_limited" });
      return;
    }
    let result: ApiResult<T>;
    try {
      result = action();
    } catch (error) {
      console.error("socket event failed", { eventName, socketId: socket.id, error });
      counters.serverErrors += 1;
      result = { ok: false, error: "server_error" };
    }
    // Deliver the coalesced broadcast before the acknowledgement, so a client
    // never acts on an ack that its own room state has not caught up to.
    if (joinedCode) rooms.get(joinedCode)?.flush();
    try {
      callback(result);
    } catch (error) {
      console.error("socket acknowledgement failed", {
        eventName,
        socketId: socket.id,
        error,
      });
    }
  };

  const currentSession = (): { room: Room; playerId: string } | null => {
    if (!joinedCode) return null;
    const room = rooms.get(joinedCode);
    const playerId = room?.pidForSocket(socket.id);
    return room && playerId ? { room, playerId } : null;
  };

  const leaveCurrentRoom = (): void => {
    if (!joinedCode) return;
    const room = rooms.get(joinedCode);
    if (room) {
      room.leaveBySocket(socket.id);
      socket.leave(room.code);
      deleteIfVacant(room);
    }
    joinedCode = null;
  };

  socket.on("room:create", (payload, callback) => {
    guard(callback, "room:create", () => {
      if (!roomCreateLimiter.take(ip)) return { ok: false, error: "rate_limited" };
      if (rooms.size >= MAX_ROOMS) return { ok: false, error: "server_busy" };
      if ((roomsPerIp.get(ip) ?? 0) >= MAX_ROOMS_PER_IP) {
        return { ok: false, error: "rate_limited" };
      }
      const language = LANGUAGES.includes(payload?.language as Language)
        ? (payload.language as Language)
        : "tr";
      leaveCurrentRoom();
      const code = makeRoomCode();
      const { broadcast, sendAssignment } = roomHooks(code);
      const room = new Room(code, language, broadcast, sendAssignment);
      rooms.set(code, room);
      // Counted after leaveCurrentRoom(), which may just have released — and
      // decremented — this socket's previous room.
      trackOwner(code, ip);
      const session = room.addHost(socket.id);
      socket.join(code);
      joinedCode = code;
      room.emit();
      return { ok: true, data: session };
    }, 10);
  });

  socket.on("room:join", (payload, callback) => {
    guard(callback, "room:join", () => {
      if (!roomJoinLimiter.take(ip)) return { ok: false, error: "rate_limited" };
      const code = normalizeCode(payload?.code);
      if (!rooms.has(code)) return { ok: false, error: "room_not_found" };
      const name = sanitizeUserText(payload?.name, MAX_NAME_LEN);
      if (!name) return { ok: false, error: "name_required" };
      if (!roomJoinIpLimiter.take(`${code}|${ip}`)) {
        return { ok: false, error: "rate_limited" };
      }
      const avatar = (AVATARS as readonly string[]).includes(payload?.avatar ?? "")
        ? (payload.avatar as string)
        : DEFAULT_AVATAR;
      // A full room is refused before leaveCurrentRoom() so a player seated
      // elsewhere keeps that seat. Re-joining your own room is decided after
      // leaving, below, since your own seat frees a slot.
      const target = rooms.get(code);
      if (
        target &&
        joinedCode !== code &&
        (!target.inLobby() || target.isFull()) &&
        target.isAudienceFull()
      ) {
        return { ok: false, error: "room_full" };
      }
      // Charged before leaveCurrentRoom() so a refusal leaves the caller's
      // current seat alone.
      if (!roomJoinRoomLimiter.take(code)) {
        return { ok: false, error: "rate_limited" };
      }
      // Release any seat this socket already holds *before* deciding whether
      // the room is full — otherwise re-joining your own full room counts your
      // own seat and demotes you to the audience.
      leaveCurrentRoom();
      const room = rooms.get(code);
      if (!room) return { ok: false, error: "room_not_found" };
      const asAudience = !room.inLobby() || room.isFull();
      if (asAudience && room.isAudienceFull()) {
        return { ok: false, error: "room_full" };
      }
      const session = room.addPlayer(socket.id, name, avatar, asAudience);
      socket.join(room.code);
      joinedCode = room.code;
      room.emit();
      return { ok: true, data: session };
    }, 3);
  });

  socket.on("room:rejoin", (payload, callback) => {
    guard(callback, "room:rejoin", () => {
      if (!rejoinLimiter.take(ip)) return { ok: false, error: "rate_limited" };
      const room = rooms.get(normalizeCode(payload?.code));
      if (!room) return { ok: false, error: "session_not_found" };
      const resumeToken =
        typeof payload?.resumeToken === "string" ? payload.resumeToken : "";
      const result = room.rejoin(resumeToken, socket.id);
      if (!result) return { ok: false, error: "session_not_found" };

      if (joinedCode && joinedCode !== room.code) leaveCurrentRoom();
      if (result.replacedSocketId) {
        io.to(result.replacedSocketId).emit("room:session-replaced");
        io.in(result.replacedSocketId).socketsLeave(room.code);
      }
      socket.join(room.code);
      joinedCode = room.code;
      room.emit();
      room.resendAssignment(result.playerId);
      const { code, playerId, resumeToken: rotatedToken, isAudience } = result;
      return {
        ok: true,
        data: { code, playerId, resumeToken: rotatedToken, isAudience },
      };
    }, 3);
  });

  socket.on("room:leave", (callback) => {
    guard(callback, "room:leave", () => {
      if (!currentSession()) return { ok: false, error: "no_room" };
      leaveCurrentRoom();
      return { ok: true, data: null };
    });
  });

  socket.on("room:setLanguage", (payload, callback) => {
    guard(callback, "room:setLanguage", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(
        current.playerId,
        payload?.phaseId,
        "language"
      );
      if (controlError) return { ok: false, error: controlError };
      if (!LANGUAGES.includes(payload?.language as Language)) {
        return { ok: false, error: "invalid_language" };
      }
      const error = current.room.setLanguage(payload.language as Language);
      return error
        ? { ok: false, error }
        : { ok: true, data: null };
    });
  });

  socket.on("game:start", (payload, callback) => {
    guard(callback, "game:start", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(
        current.playerId,
        payload?.phaseId,
        "start"
      );
      if (controlError) return { ok: false, error: controlError };
      const gameType = payload?.gameType as GameType;
      if (!GAME_TYPES.includes(gameType)) return { ok: false, error: "invalid_game" };
      const error = current.room.start(gameType, payload?.rounds);
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("game:end", (payload, callback) => {
    guard(callback, "game:end", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "end");
      if (controlError) return { ok: false, error: controlError };
      const error = current.room.endGame();
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("game:next", (payload, callback) => {
    guard(callback, "game:next", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "advance");
      if (controlError) return { ok: false, error: controlError };
      const error = current.room.next();
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("game:restart", (payload, callback) => {
    guard(callback, "game:restart", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "restart");
      if (controlError) return { ok: false, error: controlError };
      const error = current.room.returnToLobby();
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("game:rematch", (payload, callback) => {
    guard(callback, "game:rematch", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "rematch");
      if (controlError) return { ok: false, error: controlError };
      const error = current.room.rematch();
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("player:kick", (payload, callback) => {
    guard(callback, "player:kick", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "kick");
      if (controlError) return { ok: false, error: controlError };
      const targetPlayerId = safeIdentifier(payload?.playerId, 64);
      if (!targetPlayerId || targetPlayerId === current.playerId) {
        return { ok: false, error: "invalid_target" };
      }
      const result = current.room.kick(targetPlayerId);
      if (!result.ok) return { ok: false, error: result.error ?? "invalid_target" };
      if (result.socketId) {
        io.to(result.socketId).emit("room:kicked");
        io.in(result.socketId).socketsLeave(current.room.code);
      }
      deleteIfVacant(current.room);
      return { ok: true, data: null };
    });
  });

  socket.on("game:pause", (payload, callback) => {
    guard(callback, "game:pause", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "pause");
      if (controlError) return { ok: false, error: controlError };
      const error = current.room.pause();
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("game:resume", (payload, callback) => {
    guard(callback, "game:resume", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "pause");
      if (controlError) return { ok: false, error: controlError };
      const error = current.room.resume();
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("player:setSeat", (payload, callback) => {
    guard(callback, "player:setSeat", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "seat");
      if (controlError) return { ok: false, error: controlError };
      const targetPlayerId = safeIdentifier(payload?.playerId, 64);
      if (!targetPlayerId || typeof payload?.audience !== "boolean") {
        return { ok: false, error: "invalid_target" };
      }
      const error = current.room.setSeat(targetPlayerId, payload.audience);
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("room:setCustomPrompts", (payload, callback) => {
    guard(callback, "room:setCustomPrompts", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "content");
      if (controlError) return { ok: false, error: controlError };
      const result = current.room.setCustomPrompts(payload?.prompts);
      return "error" in result
        ? { ok: false, error: result.error }
        : { ok: true, data: { count: result.count } };
    }, 5);
  });

  socket.on("room:setCustomQuestions", (payload, callback) => {
    guard(callback, "room:setCustomQuestions", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      const controlError = current.room.controlError(current.playerId, payload?.phaseId, "content");
      if (controlError) return { ok: false, error: controlError };
      const result = current.room.setCustomQuestions(payload?.questions);
      return "error" in result
        ? { ok: false, error: result.error }
        : { ok: true, data: { count: result.count } };
    }, 5);
  });

  socket.on("answer:submit", (payload, callback) => {
    guard(callback, "answer:submit", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      if (current.room.isPaused()) return { ok: false, error: "game_paused" };
      const accepted = current.room.submitAnswer(
        current.playerId,
        safeIdentifier(payload?.matchupId, 64),
        sanitizeUserText(payload?.text, MAX_ANSWER_LEN)
      );
      return accepted
        ? { ok: true, data: null }
        : { ok: false, error: "submit_failed" };
    });
  });

  socket.on("vote:submit", (payload, callback) => {
    guard(callback, "vote:submit", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      if (current.room.isPaused()) return { ok: false, error: "game_paused" };
      const accepted = current.room.submitVote(
        current.playerId,
        safeIdentifier(payload?.matchupId, 64),
        safeIdentifier(payload?.answerId, 64)
      );
      return accepted
        ? { ok: true, data: null }
        : { ok: false, error: "vote_failed" };
    });
  });

  socket.on("trivia:answer", (payload, callback) => {
    guard(callback, "trivia:answer", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      if (current.room.isPaused()) return { ok: false, error: "game_paused" };
      if (typeof payload?.optionIndex !== "number" || !Number.isInteger(payload.optionIndex)) {
        return { ok: false, error: "submit_failed" };
      }
      const accepted = current.room.submitTriviaAnswer(
        current.playerId,
        safeIdentifier(payload?.questionId, 64),
        payload.optionIndex
      );
      return accepted
        ? { ok: true, data: null }
        : { ok: false, error: "submit_failed" };
    });
  });

  socket.on("bluff:lie", (payload, callback) => {
    guard(callback, "bluff:lie", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      if (current.room.isPaused()) return { ok: false, error: "game_paused" };
      const error = current.room.submitLie(
        current.playerId,
        safeIdentifier(payload?.questionId, 64),
        sanitizeUserText(payload?.text, MAX_LIE_LEN)
      );
      return error ? { ok: false, error } : { ok: true, data: null };
    });
  });

  socket.on("bluff:pick", (payload, callback) => {
    guard(callback, "bluff:pick", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      if (current.room.isPaused()) return { ok: false, error: "game_paused" };
      const accepted = current.room.submitPick(
        current.playerId,
        safeIdentifier(payload?.questionId, 64),
        safeIdentifier(payload?.optionId, 64)
      );
      return accepted ? { ok: true, data: null } : { ok: false, error: "vote_failed" };
    });
  });

  socket.on("reaction:send", (payload, callback) => {
    guard(callback, "reaction:send", () => {
      const current = currentSession();
      if (!current) return { ok: false, error: "no_room" };
      if (!reactionBucket.take() || !reactionRoomLimiter.take(current.room.code)) {
        return { ok: false, error: "rate_limited" };
      }
      const emoji = safeIdentifier(payload?.emoji, 8);
      if (!(REACTIONS as readonly string[]).includes(emoji)) {
        return { ok: false, error: "invalid_reaction" };
      }
      const sender = current.room.getReactionSender(current.playerId);
      if (!sender) return { ok: false, error: "no_room" };
      // Only the TV draws reactions; a full room of phones need not hear them.
      const host = current.room.hostSocketId();
      if (host) io.to(host).emit("room:reaction", { ...sender, emoji });
      return { ok: true, data: null };
    });
  });

  socket.on("disconnect", () => {
    const current = currentSession();
    if (!current) return;
    current.room.handleDisconnect(socket.id);
    current.room.emit();
    setTimeout(() => deleteIfVacant(current.room), VACANT_RECHECK_MS).unref();
  });
});

if (isProd) {
  // npm workspaces launches `npm --workspace server run start` with cwd set to
  // `/server`, while Render and Docker launch from the repository root.
  const rootCandidate = path.resolve(process.cwd(), "client/dist");
  const clientDist = existsSync(rootCandidate)
    ? rootCandidate
    : path.resolve(process.cwd(), "../client/dist");
  const indexPath = path.join(clientDist, "index.html");
  if (!existsSync(indexPath)) {
    // Tests import this module with NODE_ENV=production to exercise the origin
    // allowlist without building the client. Degrade to an API-only server
    // instead of throwing at import time.
    console.warn(
      `client bundle not found at ${clientDist} — serving API and Socket.IO only`
    );
  } else {
    const publicOrigin = allowedOrigins[0];
    const indexHtml = readFileSync(indexPath, "utf8")
      .replaceAll("__PUBLIC_ORIGIN__", publicOrigin);
    // index: false only stops directory lookups, so an explicit /index.html
    // would otherwise be served straight from disk with the placeholder intact.
    app.get("/index.html", (_request, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.type("html").send(indexHtml);
    });
    app.use(
      express.static(clientDist, {
        index: false,
        dotfiles: "deny",
        setHeaders: (response, filePath) => {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else {
            response.setHeader("Cache-Control", "no-cache");
          }
        },
      })
    );
    // Express 5 dropped the bare "*" path. The braces matter: a plain "/*splat"
    // requires at least one segment, which would leave "/" — the entry point
    // every player loads — with no route at all.
    app.get("/{*splat}", (request, res) => {
      // A missing bundle must 404 rather than fall through to the shell: the
      // browser reports the HTML it gets back as a MIME type error, which
      // buries the real cause.
      if (request.path.startsWith("/assets/")) {
        res.status(404).type("txt").send("Not found");
        return;
      }
      res.setHeader("Cache-Control", "no-cache");
      res.type("html").send(indexHtml);
    });
  }
}

// ---- restart persistence ----

const snapshotStore = storeFromEnv(process.env);
const REGISTRY_SNAPSHOT_VERSION = 1;
/** A snapshot this old describes rooms whose players have long gone. */
const SNAPSHOT_MAX_AGE_MS = 15 * 60_000;
const SNAPSHOT_INTERVAL_MS = (() => {
  const raw = Number(process.env.MATAH_SNAPSHOT_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 1_000 ? raw : 15_000;
})();
// One letter shorter is accepted so a snapshot taken before codes grew still restores.
const VALID_CODE = new RegExp(`^[A-Z]{${ROOM_CODE_LENGTH - 1},${ROOM_CODE_LENGTH}}$`);

interface RegistrySnapshot {
  version: number;
  savedAt: number;
  rooms: { owner: string; room: RoomSnapshot }[];
}

let persistenceActive = false;
// A store that could not be read still holds the last good snapshot.
let restoreFailed = false;
let snapshotHandle: NodeJS.Timeout | null = null;
let savedVersion = -1;
let saveChain: Promise<unknown> = Promise.resolve();

/**
 * Write every live room to the configured store. Saves are chained, so the
 * periodic save and the shutdown save never interleave their writes.
 *
 * `afterSerialize` runs in the same tick the snapshot is serialized, before the
 * store write is awaited. Shutdown uses it to stop room clocks at exactly the
 * state that was captured, so nothing advances while the write is in flight.
 */
function saveSnapshot(afterSerialize?: () => void): Promise<number> {
  const run = async (): Promise<number> => {
    if (!snapshotStore) return 0;
    const version = registryVersion;
    const snapshot: RegistrySnapshot = {
      version: REGISTRY_SNAPSHOT_VERSION,
      savedAt: Date.now(),
      rooms: [...rooms].map(([code, room]) => ({
        owner: roomOwners.get(code) ?? "",
        room: room.toSnapshot(),
      })),
    };
    const payload = JSON.stringify(snapshot);
    afterSerialize?.();
    await snapshotStore.save(payload);
    savedVersion = version;
    lastSnapshotAt = snapshot.savedAt;
    return snapshot.rooms.length;
  };
  const next = saveChain.then(run, run);
  saveChain = next.catch(() => undefined);
  return next;
}

async function restoreSnapshot(): Promise<number> {
  if (!snapshotStore) return 0;
  const raw = await snapshotStore.load();
  if (!raw) return 0;
  const snapshot = JSON.parse(raw) as RegistrySnapshot;
  if (snapshot?.version !== REGISTRY_SNAPSHOT_VERSION || !Array.isArray(snapshot.rooms)) {
    console.warn("ignoring a room snapshot in an unknown format");
    return 0;
  }
  if (!(Date.now() - snapshot.savedAt <= SNAPSHOT_MAX_AGE_MS)) {
    console.warn("ignoring a room snapshot older than the restore window");
    return 0;
  }
  let restored = 0;
  for (const entry of snapshot.rooms) {
    const code = entry?.room?.code;
    if (typeof code !== "string" || !VALID_CODE.test(code) || rooms.has(code)) continue;
    if (rooms.size >= MAX_ROOMS) break;
    try {
      const { broadcast, sendAssignment } = roomHooks(code);
      const room = Room.fromSnapshot(entry.room, broadcast, sendAssignment);
      rooms.set(code, room);
      if (typeof entry.owner === "string" && entry.owner) trackOwner(code, entry.owner);
      // Everyone is disconnected; whoever never comes back expires like after
      // any other drop, and an emptied room is reclaimed.
      setTimeout(() => deleteIfVacant(room), VACANT_RECHECK_MS).unref();
      restored += 1;
    } catch (error) {
      console.warn("skipping a room that could not be restored", {
        code,
        error: (error as Error).message,
      });
    }
  }
  return restored;
}

async function startPersistence(): Promise<void> {
  if (!snapshotStore || persistenceActive) return;
  persistenceActive = true;
  restoreFailed = false;
  try {
    const restored = await restoreSnapshot();
    if (restored > 0) {
      console.log(`Restored ${restored} room(s) from ${snapshotStore.describe()}`);
    }
  } catch (error) {
    restoreFailed = true;
    console.error(`Could not restore rooms from ${snapshotStore.describe()}`, (error as Error).message);
  }
  savedVersion = registryVersion;
  snapshotHandle = setInterval(() => {
    if (registryVersion === savedVersion) return;
    saveSnapshot().catch((error: Error) => {
      counters.snapshotSaveFailures += 1;
      console.error(`Could not save rooms to ${snapshotStore.describe()}`, error.message);
    });
  }, SNAPSHOT_INTERVAL_MS);
  snapshotHandle.unref();
}

let shuttingDown = false;
export async function startServer(port = PORT): Promise<number> {
  draining = false;
  if (!sweepHandle) {
    sweepIdleRooms();
    sweepHandle = setInterval(sweepIdleRooms, SWEEP_MS);
    sweepHandle.unref();
  }
  if (!stallHandle) {
    stallHandle = setInterval(dropStalledSessions, STALL_CHECK_MS);
    stallHandle.unref();
  }
  if (httpServer.listening) {
    const address = httpServer.address();
    return typeof address === "object" && address ? address.port : port;
  }
  await startPersistence();
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    httpServer.once("error", onError);
    httpServer.listen(port, () => {
      httpServer.off("error", onError);
      const address = httpServer.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      console.log(`🎉 Matah server on http://localhost:${actualPort} (prod=${isProd})`);
      resolve(actualPort);
    });
  });
}

// How long to wait for clients to acknowledge the restart notice. io.close()
// discards packets still queued, and a long-polling client only collects them on
// its next request, so delivery is confirmed rather than assumed. Old clients
// never acknowledge; they cost this much once, at shutdown.
const RESTART_NOTICE_ACK_MS = 500;

/** Set while shutting down: the final snapshot must be the last word on game state. */
let draining = false;

export async function stopServer(): Promise<void> {
  draining = true;
  if (sweepHandle) clearInterval(sweepHandle);
  sweepHandle = null;
  if (stallHandle) clearInterval(stallHandle);
  stallHandle = null;
  if (snapshotHandle) clearInterval(snapshotHandle);
  snapshotHandle = null;
  let savedDurably = false;
  if (persistenceActive && snapshotStore) {
    persistenceActive = false;
    // Always written, even with no rooms, so an older snapshot is not
    // resurrected by the next boot — unless it never loaded, in which case an
    // empty write would destroy the only copy an operator could still recover.
    try {
      if (restoreFailed && rooms.size === 0) {
        console.warn(`Not overwriting ${snapshotStore.describe()}: it could not be read at startup`);
      } else {
        const saved = await saveSnapshot(() => {
          for (const room of rooms.values()) room.freezeClocks();
        });
        console.log(`Saved ${saved} room(s) to ${snapshotStore.describe()}`);
        savedDurably = true;
      }
    } catch (error) {
      console.error(`Could not save rooms to ${snapshotStore.describe()}`, (error as Error).message);
    }
  }
  // "Your game is saved" is only true after a successful save, and only worth
  // saying to sockets that are in a room.
  const announceTo = savedDurably ? [...rooms.keys()] : [];
  if (announceTo.length > 0) {
    await new Promise<void>((resolve) => {
      io.to(announceTo)
        .timeout(RESTART_NOTICE_ACK_MS)
        .emit("room:server-restarting", () => resolve());
      // Fires once every recipient has acknowledged, or when the timeout passes.
    });
  }
  // Clocks were frozen when the snapshot was serialized; only now, with the
  // notice delivered, is the destructive teardown safe.
  for (const room of rooms.values()) room.dispose();
  rooms.clear();
  roomOwners.clear();
  roomsPerIp.clear();
  liveConnections.clear();
  if (!httpServer.listening) return;
  await new Promise<void>((resolve) => io.close(() => resolve()));
}

const shutdown = (signal: string): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; closing Matah server`);
  void stopServer().then(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
};

const isDirectEntry = process.argv[1]
  ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  : false;

if (isDirectEntry) {
  void startServer().catch((error) => {
    console.error("Failed to start Matah server", error);
    process.exit(1);
  });
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
