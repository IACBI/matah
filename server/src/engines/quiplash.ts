import { randomInt, randomUUID } from "node:crypto";
import type {
  Credit,
  Highlight,
  Matchup,
  MatchupResult,
  PlayerAssignment,
} from "../../../shared/src/index.js";
import {
  DEFAULT_AVATAR,
  DEFAULT_TOTAL_ROUNDS,
  MATCHUP_POINT_POOL,
  MIN_PLAYERS,
  SUBMIT_BONUS,
} from "../../../shared/src/index.js";
import type {
  EngineContext,
  EngineSnapshot,
  EngineView,
  GameEngine,
} from "../engine.js";
import { pickPromptsForSlots, pickSafetyAnswer } from "../content/prompts.js";

const ANSWER_SECONDS = 60;
const VOTE_SECONDS = 20;
const MIN_VOTE_DISPLAY_SECONDS = 3;
/** Long enough to see who voted for what and laugh; the round results repeat it. */
const REVEAL_SECONDS = 5;
const RESULTS_SECONDS = 9;
/** A full room has eight matchups to read; the base time only covers this many. */
const MATCHUPS_READ_IN_TIME = 3;
const RESULTS_SECONDS_PER_EXTRA = 2;
const HIGHLIGHT_COUNT = 3;
/**
 * Results screens to sit through, each RESULTS_SECONDS long, while too few
 * players are online to play a round. Long enough to ride out a phone that
 * drops and comes back; short enough that a room nobody returns to ends.
 */
const MAX_RESULTS_WAITS = 3;

/** An answer that drew votes, kept for the end-of-game highlights. */
interface QuipCandidate {
  authorId: string;
  prompt: string;
  text: string;
  author: Credit;
  votes: number;
  points: number;
}

/** Everything `QuiplashEngine` needs to be rebuilt after a restart. */
interface QuiplashSnapshot {
  round: number;
  totalRounds: number;
  matchups: Matchup[];
  matchupAuthors: string[][];
  currentMatchupIndex: number;
  lastResults: MatchupResult[] | null;
  votingActive: boolean;
  /** Absent in snapshots written before matchups were revealed one by one. */
  revealActive?: boolean;
  revealed?: [string, MatchupResult][];
  answeringActive: boolean;
  votingElapsedMs: number;
  eligibleVoterIds: string[];
  assignedCount: [string, number][];
  answeredCount: [string, number][];
  usedPrompts: string[];
  promptSeenBy: [string, string[]][];
  avoidPrompts: string[];
  customPrompts: string[];
  candidates: QuipCandidate[];
  /** Absent in snapshots written before audience votes were weighted: all seated. */
  audienceVoterIds?: [string, string[]][];
}

/**
 * Fisher-Yates over a copy. Both callers below exist to protect the anonymity
 * of a vote, so the order must not be derivable from anything a client sees.
 */
function shuffled<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export class QuiplashEngine implements GameEngine {
  readonly type = "quiplash" as const;

  private round = 0;
  private totalRounds: number;
  private matchups: Matchup[] = [];
  /** Outcomes already shown this round, by matchup id. */
  private revealed = new Map<string, MatchupResult>();
  private matchupAuthors: string[][] = [];
  private currentMatchupIndex = 0;
  private lastResults: MatchupResult[] | null = null;
  private votingActive = false;
  /** The current matchup's vote is closed and its outcome is on screen. */
  private revealActive = false;
  private answeringActive = false;
  private voteMinHandle: NodeJS.Timeout | null = null;
  private votingStartedAt = 0;
  /**
   * Who may gate the early advance for the active matchup, captured when it
   * opens. Someone who joins or reconnects mid-vote may still vote, but must
   * not hold the room on a 20-second timer they were never part of.
   */
  private eligibleVoterIds = new Set<string>();
  /** How many matchups each player authors this round (see handleAnswer). */
  private assignedCount = new Map<string, number>();
  private answeredCount = new Map<string, number>();

  /**
   * matchup id -> voters who were audience when they voted. Recorded at vote
   * time: a spectator promoted or leaving later keeps the weight they voted with.
   */
  private audienceVoters = new Map<string, Set<string>>();

  private usedPrompts = new Set<string>();
  /** prompt -> players who have already written for it, across the game. */
  private promptSeenBy = new Map<string, Set<string>>();
  private candidates: QuipCandidate[] = [];
  /** Consecutive results waits since the last round began. Transient: not snapshotted. */
  private resultsWaits = 0;

  constructor(
    private ctx: EngineContext,
    rounds = DEFAULT_TOTAL_ROUNDS,
    private avoidPrompts: ReadonlySet<string> = new Set(),
    private recordPrompt: (prompt: string) => void = () => {},
    private customPrompts: readonly string[] = [],
  ) {
    this.totalRounds = rounds;
  }

  start(): void {
    this.round = 0;
    this.beginRound();
  }

  private beginRound(): void {
    this.round += 1;
    this.lastResults = null;
    this.revealed.clear();
    this.resultsWaits = 0;
    this.currentMatchupIndex = 0;
    // Size the round by who is actually online. Handing prompts to a player
    // who is holding a disconnect lease only publishes a canned safety quip
    // under their name.
    const players = this.ctx.connectedPlayers();
    const n = players.length;

    // Pair first, then choose prompts, so selection can see who will author
    // each one. Cyclic pairing: matchup i is written by seats i and i+1 of an
    // order reshuffled every round. Pairing along the broadcast player order
    // instead would let anyone in the room read a matchup's two authors off
    // its index while its answers are still meant to be anonymous. The matchups
    // are shuffled as well: neighbours in the cycle share an author, so revealing
    // one matchup would otherwise name half of the next.
    const seating = shuffled(players);
    this.matchupAuthors = shuffled(
      seating.map((_, i) => [seating[i].id, seating[(i + 1) % n].id]),
    );
    const prompts = pickPromptsForSlots(
      this.ctx.language,
      this.matchupAuthors.map((authors) => ({ authors })),
      new Set([...this.avoidPrompts, ...this.usedPrompts]),
      this.promptSeenBy,
      this.customPrompts,
    );

    this.matchups = prompts.map((prompt, i) => {
      this.usedPrompts.add(prompt);
      this.recordPrompt(prompt);
      const seen = this.promptSeenBy.get(prompt) ?? new Set<string>();
      for (const authorId of this.matchupAuthors[i]) seen.add(authorId);
      this.promptSeenBy.set(prompt, seen);
      return { id: randomUUID(), prompt, answers: [], votes: {} };
    });

    this.audienceVoters.clear();
    this.assignedCount.clear();
    this.answeredCount.clear();
    for (const authors of this.matchupAuthors) {
      // A lone player is seated opposite themselves, but writes only once.
      for (const id of new Set(authors)) {
        this.assignedCount.set(id, (this.assignedCount.get(id) ?? 0) + 1);
      }
    }

    this.ctx.resetFlags();
    this.answeringActive = true;

    for (const player of players) {
      this.ctx.sendAssignment(player.id, this.assignmentFor(player.id));
    }

    this.ctx.setPhase("answering", ANSWER_SECONDS, () => this.beginVoting());
  }

  /** The prompts a player is responsible for this round. */
  private assignmentFor(playerId: string): PlayerAssignment {
    const prompts = this.matchupAuthors
      .map((authors, mi) =>
        authors.includes(playerId)
          ? {
              matchupId: this.matchups[mi].id,
              prompt: this.matchups[mi].prompt,
              submitted: this.matchups[mi].answers.some(
                (answer) => answer.playerId === playerId && !answer.isSafety,
              ),
            }
          : null
      )
      .filter((x): x is PlayerAssignment["prompts"][number] => x !== null);
    // The room state deliberately stops saying who has voted while a matchup is
    // open, so a reconnecting voter gets their own flag back through here.
    const active = this.votingActive
      ? (this.matchups[this.currentMatchupIndex] ?? null)
      : null;
    const voted = active !== null && this.ctx.getPlayer(playerId)?.hasVoted === true;
    return { prompts, votedMatchupId: voted ? active.id : null };
  }

  /** Re-sendable assignment also identifies authors during anonymous voting. */
  currentAssignment(playerId: string) {
    // Even an empty one: a round dealt while everyone was offline has no prompts,
    // and a phone told nothing would go on offering the last round's.
    const running = this.answeringActive || this.votingActive || this.revealActive;
    return running ? this.assignmentFor(playerId) : null;
  }

  handleAnswer(playerId: string, matchupId: string, text: string): boolean {
    if (!this.answeringActive) return false;
    const mi = this.matchups.findIndex((m) => m.id === matchupId);
    if (mi === -1) return false;
    const player = this.ctx.getPlayer(playerId);
    if (!player) return false;
    if (!this.matchupAuthors[mi].includes(playerId)) return false;
    const matchup = this.matchups[mi];
    if (matchup.answers.some((a) => a.playerId === playerId)) return false;
    // The socket layer already sanitized and bounded this by code point, so
    // truncating again here would only risk splitting a surrogate pair. An
    // empty answer is a rejection, not a scoreable "…" that can win votes.
    if (!text.trim()) return false;

    matchup.answers.push({
      answerId: randomUUID(),
      playerId,
      playerName: player.name,
      text,
      isSafety: false,
    });

    const answered = (this.answeredCount.get(playerId) ?? 0) + 1;
    this.answeredCount.set(playerId, answered);
    player.hasSubmitted = answered >= (this.assignedCount.get(playerId) ?? 0);

    this.ctx.emit();
    if (this.everyoneAnswered()) this.beginVoting();
    return true;
  }

  /**
   * Whether every player who still owes an answer has given it. A player who
   * was not assigned a matchup this round (one who joined or reconnected after
   * it began) owes nothing and must not hold the round open.
   */
  private everyoneAnswered(): boolean {
    return this.ctx
      .players()
      .every(
        (p) =>
          this.ctx.isAway(p) ||
          p.hasSubmitted ||
          (this.assignedCount.get(p.id) ?? 0) === 0
      );
  }

  private beginVoting(): void {
    if (!this.answeringActive) return;
    this.answeringActive = false;
    this.fillSafetyAnswers();
    // Answers are stored in submission order with the canned safety quips
    // appended last, which is enough to tell voters which text is whose. Fix a
    // random display order once, here, so it stays put across every broadcast
    // of the matchup.
    for (const matchup of this.matchups) matchup.answers = shuffled(matchup.answers);
    this.currentMatchupIndex = -1;
    this.advanceMatchup();
  }

  /**
   * "Safety quips": authors who ran out of time get a canned funny answer so
   * their matchup stays votable instead of being skipped.
   */
  private fillSafetyAnswers(): void {
    for (const [mi, matchup] of this.matchups.entries()) {
      for (const authorId of this.matchupAuthors[mi]) {
        if (matchup.answers.some((a) => a.playerId === authorId)) continue;
        const author = this.ctx.getPlayer(authorId);
        if (!author) continue;
        matchup.answers.push({
          answerId: randomUUID(),
          playerId: authorId,
          playerName: author.name,
          text: pickSafetyAnswer(this.ctx.language),
          isSafety: true,
        });
      }
    }
  }

  private advanceMatchup(): void {
    this.clearVoteMinTimer();
    this.votingActive = false;
    this.revealActive = false;
    this.currentMatchupIndex += 1;
    // Skip matchups that can't be voted on: not enough answers, all canned,
    // or nobody connected who is allowed to vote. (eligibleVoters already
    // includes the audience.)
    while (
      this.currentMatchupIndex < this.matchups.length &&
      (this.matchups[this.currentMatchupIndex].answers.length < 2 ||
        this.matchups[this.currentMatchupIndex].answers.every((a) => a.isSafety) ||
        this.eligibleVoters(this.matchupAuthors[this.currentMatchupIndex]).length === 0)
    ) {
      this.currentMatchupIndex += 1;
    }
    if (this.currentMatchupIndex >= this.matchups.length) {
      this.beginResults();
      return;
    }
    this.ctx.resetFlags();
    this.votingActive = true;
    this.votingStartedAt = this.ctx.now();
    this.eligibleVoterIds = new Set(
      this.eligibleVoters(this.matchupAuthors[this.currentMatchupIndex]).map((p) => p.id)
    );
    this.ctx.setPhase("voting", VOTE_SECONDS, () => this.revealMatchup());
  }

  /**
   * Close the vote and hold the outcome on screen before moving on. Points are
   * only shown here; `beginResults` awards them once for the whole round.
   */
  private revealMatchup(): void {
    if (!this.votingActive) return;
    this.clearVoteMinTimer();
    const matchup = this.matchups[this.currentMatchupIndex];
    if (!matchup || Object.keys(matchup.votes).length === 0) {
      this.advanceMatchup();
      return;
    }
    this.revealed.set(matchup.id, this.scoreMatchup(matchup));
    this.votingActive = false;
    this.revealActive = true;
    this.ctx.setPhase("voting", REVEAL_SECONDS, () => this.advanceMatchup());
  }

  handleVote(playerId: string, matchupId: string, answerId: string): boolean {
    if (!this.votingActive) return false;
    const matchup = this.matchups[this.currentMatchupIndex];
    if (!matchup || matchup.id !== matchupId) return false;
    // Audience members may vote too, hence getParticipant.
    const player = this.ctx.getParticipant(playerId);
    if (!player) return false;
    const authors = this.matchupAuthors[this.currentMatchupIndex];
    if (authors.includes(playerId)) return false; // can't vote your own
    if (matchup.votes[playerId]) return false; // already voted
    const answer = matchup.answers.find((a) => a.answerId === answerId);
    if (!answer) return false;
    if (answer.playerId === playerId) return false;

    matchup.votes[playerId] = answerId;
    if (player.isAudience) {
      const crowd = this.audienceVoters.get(matchup.id) ?? new Set<string>();
      crowd.add(playerId);
      this.audienceVoters.set(matchup.id, crowd);
    }
    player.hasVoted = true;
    this.ctx.emit();

    this.advanceWhenVotingComplete(authors);
    return true;
  }

  private eligibleVoters(authors: string[]) {
    return [...this.ctx.players(), ...this.ctx.audience()].filter(
      (p) => !this.ctx.isAway(p) && !authors.includes(p.id)
    );
  }

  private advanceWhenVotingComplete(authors: string[]): void {
    // Only the voters present when this matchup opened gate the early advance;
    // a late arrival who has not voted must not extend the timer for everyone.
    const eligible = this.eligibleVoters(authors).filter((p) =>
      this.eligibleVoterIds.has(p.id)
    );
    if (!eligible.every((p) => p.hasVoted)) return;
    // With three players a matchup has a single voter. If they vote and then
    // drop, everyone who could vote has; if they drop first, hold the timer.
    const votes = this.matchups[this.currentMatchupIndex]?.votes ?? {};
    if (eligible.length === 0 && Object.keys(votes).length === 0) return;
    const remainingMs =
      MIN_VOTE_DISPLAY_SECONDS * 1000 - (this.ctx.now() - this.votingStartedAt);
    if (remainingMs <= 0) {
      this.revealMatchup();
    } else if (!this.voteMinHandle) {
      this.voteMinHandle = setTimeout(() => {
        this.voteMinHandle = null;
        if (!this.votingActive) return;
        const currentAuthors = this.matchupAuthors[this.currentMatchupIndex] ?? [];
        this.advanceWhenVotingComplete(currentAuthors);
      }, remainingMs);
      this.voteMinHandle.unref();
    }
  }

  private clearVoteMinTimer(): void {
    if (this.voteMinHandle) clearTimeout(this.voteMinHandle);
    this.voteMinHandle = null;
  }

  /**
   * A participant was kicked. Strip their answers and votes from every matchup
   * and drop them as an author, so nothing they left behind is shown, voted on,
   * or counted. Then re-check completion (and skip the active matchup if it is
   * no longer votable).
   */
  handlePlayerRemoved(playerId: string): void {
    for (const [mi, matchup] of this.matchups.entries()) {
      matchup.answers = matchup.answers.filter((a) => a.playerId !== playerId);
      delete matchup.votes[playerId];
      this.audienceVoters.get(matchup.id)?.delete(playerId);
      this.matchupAuthors[mi] = this.matchupAuthors[mi].filter(
        (id) => id !== playerId
      );
    }
    const wroteIt = (result: MatchupResult) =>
      result.answers.some((answer) => answer.playerId === playerId);
    this.lastResults = this.lastResults?.filter((result) => !wroteIt(result)) ?? null;
    this.candidates = this.candidates.filter(({ authorId }) => authorId !== playerId);
    // If we're mid-vote on a matchup that just lost an answer, it can no longer
    // be voted on — move to the next votable one.
    // The same goes for one whose outcome is on screen.
    if (this.votingActive || this.revealActive) {
      const active = this.matchups[this.currentMatchupIndex];
      if (!active || active.answers.length < 2) {
        this.advanceMatchup();
        return;
      }
    }
    this.handlePlayerDisconnect();
  }

  /** Re-check phase completion when a player drops (see GameEngine). */
  handlePlayerDisconnect(): void {
    // Never fast-forward an abandoned room; the idle sweep will reclaim it.
    if (!this.ctx.players().some((p) => p.connected)) return;

    if (this.answeringActive) {
      if (this.everyoneAnswered()) this.beginVoting();
    } else if (this.votingActive) {
      const authors = this.matchupAuthors[this.currentMatchupIndex] ?? [];
      this.advanceWhenVotingComplete(authors);
    }
  }

  /**
   * Score the round.
   *
   * Every answer a player actually wrote earns a flat bonus, including in
   * matchups that were skipped for lack of voters — writing something must
   * always beat letting the clock run out, and nothing in a party game feels
   * worse than filling in three prompts for zero points.
   *
   * Vote share then splits a pool that scales with how many of the answers
   * were real. One human against a canned safety quip halves the pool, so
   * being paired with someone who timed out stops being the highest-scoring
   * event in the game, and votes cast for the quip count in the denominator
   * so share means "share of the room".
   *
   * Audience votes count as one bloc, so a room of spectators cannot outvote
   * the seated players. Each seated vote weighs 1. The bloc weighs its vote
   * count capped at half the seated votes, or 1 when no seated player voted,
   * and that weight is split evenly across its voters. Displayed vote counts
   * stay raw; only points use the weights.
   */
  private beginResults(): void {
    const bonus = SUBMIT_BONUS * this.round;
    const bonusFor = new Map<string, number>();
    for (const matchup of this.matchups) {
      for (const answer of matchup.answers) {
        if (answer.isSafety) continue;
        bonusFor.set(answer.playerId, (bonusFor.get(answer.playerId) ?? 0) + bonus);
      }
    }

    const results: MatchupResult[] = [];
    for (const matchup of this.matchups) {
      if (matchup.answers.length < 2) {
        this.awardRemainingAuthor(matchup);
        continue;
      }
      results.push(this.awardMatchup(matchup));
    }
    for (const [playerId, points] of bonusFor) this.ctx.award(playerId, points);

    this.lastResults = results;
    this.votingActive = false;
    this.revealActive = false;
    const seconds =
      RESULTS_SECONDS +
      Math.max(0, results.length - MATCHUPS_READ_IN_TIME) * RESULTS_SECONDS_PER_EXTRA;
    this.ctx.setPhase("results", seconds, () => this.afterResults());
  }

  /** What the room was shown, if it was; votes that vanish later change nothing. */
  private resultOf(matchup: Matchup): MatchupResult {
    return this.revealed.get(matchup.id) ?? this.scoreMatchup(matchup);
  }

  private awardMatchup(matchup: Matchup): MatchupResult {
    const result = this.resultOf(matchup);
    for (const answer of result.answers) {
      this.ctx.award(answer.playerId, answer.pointsAwarded);
      if (answer.isSafety || answer.votes === 0) continue;
      this.candidates.push({
        authorId: answer.playerId,
        prompt: matchup.prompt,
        text: answer.text,
        author: this.creditFor(answer.playerId) ?? {
          name: answer.playerName,
          avatar: DEFAULT_AVATAR,
        },
        votes: answer.votes,
        points: answer.pointsAwarded,
      });
    }
    return result;
  }

  /**
   * An author was removed after the reveal. Their words are not shown again, but
   * the other author keeps the points the room already saw.
   */
  private awardRemainingAuthor(matchup: Matchup): void {
    for (const answer of this.revealed.get(matchup.id)?.answers ?? []) {
      if (this.ctx.getPlayer(answer.playerId)) {
        this.ctx.award(answer.playerId, answer.pointsAwarded);
      }
    }
  }

  settleEarly(): void {
    if (!this.votingActive && !this.revealActive) return;
    const revealed = this.currentMatchupIndex + (this.revealActive ? 1 : 0);
    for (const matchup of this.matchups.slice(0, revealed)) {
      if (matchup.answers.length >= 2) this.awardMatchup(matchup);
      else this.awardRemainingAuthor(matchup);
    }
    this.votingActive = false;
    this.revealActive = false;
  }

  private creditFor(id: string): Credit | null {
    const person = this.ctx.getParticipant(id);
    return person ? { name: person.name, avatar: person.avatar } : null;
  }

  /** One matchup's votes and points, by the rules on `beginResults`. Awards nothing. */
  private scoreMatchup(matchup: Matchup): MatchupResult {
    const audience = this.audienceVoters.get(matchup.id) ?? new Set<string>();
    const seated: Record<string, number> = {};
    const crowd: Record<string, number> = {};
    for (const a of matchup.answers) {
      seated[a.answerId] = 0;
      crowd[a.answerId] = 0;
    }
    let seatedTotal = 0;
    let crowdTotal = 0;
    for (const [voterId, voted] of Object.entries(matchup.votes)) {
      if (seated[voted] === undefined) continue;
      if (audience.has(voterId)) {
        crowd[voted] += 1;
        crowdTotal += 1;
      } else {
        seated[voted] += 1;
        seatedTotal += 1;
      }
    }
    const crowdCap = seatedTotal > 0 ? seatedTotal / 2 : 1;
    const crowdWeight = Math.min(crowdTotal, crowdCap);
    const perCrowdVote = crowdTotal > 0 ? crowdWeight / crowdTotal : 0;
    const totalWeight = seatedTotal + crowdWeight;
    const humanCount = matchup.answers.filter((a) => !a.isSafety).length;
    const pool = (MATCHUP_POINT_POOL * this.round * humanCount) / matchup.answers.length;

    return {
      prompt: matchup.prompt,
      answers: matchup.answers.map((a) => {
        const weight = seated[a.answerId] + crowd[a.answerId] * perCrowdVote;
        return {
          playerId: a.playerId,
          playerName: a.playerName,
          text: a.text,
          isSafety: a.isSafety,
          votes: seated[a.answerId] + crowd[a.answerId],
          pointsAwarded:
            a.isSafety || totalWeight === 0 ? 0 : Math.round((weight / totalWeight) * pool),
          submitBonus: a.isSafety ? 0 : SUBMIT_BONUS * this.round,
          voters: Object.entries(matchup.votes)
            .filter(([, answerId]) => answerId === a.answerId)
            .map(([voterId]) => this.creditFor(voterId))
            .filter((voter): voter is Credit => voter !== null),
        };
      }),
    };
  }

  private afterResults(): void {
    if (this.round >= this.totalRounds) {
      this.ctx.toScoreboard(15);
      return;
    }
    // Room only ends a game once seated players fall below MIN_PLAYERS, and
    // seated includes offline players. So with 3 seated and 2 online, a round
    // would pair one author against themselves. Hold the results screen
    // instead. Zero online is left alone: the idle sweep reclaims that room.
    const online = this.ctx.connectedPlayers().length;
    if (online > 0 && online < MIN_PLAYERS) {
      if (this.resultsWaits >= MAX_RESULTS_WAITS) {
        this.ctx.toScoreboard(15);
        return;
      }
      this.resultsWaits += 1;
      this.ctx.setPhase("results", RESULTS_SECONDS, () => this.afterResults());
      return;
    }
    this.beginRound();
  }

  /** The most-voted real answers of the whole game. */
  highlights(): Highlight[] {
    return [...this.candidates]
      .sort((a, b) => b.votes - a.votes || b.points - a.points)
      .slice(0, HIGHLIGHT_COUNT)
      .map(({ prompt, text, author, votes }) => ({
        kind: "quip",
        prompt,
        text,
        authors: [author],
        votes,
      }));
  }

  /** Voting keeps a timer of its own for the minimum display time. */
  pause(): void {
    this.clearVoteMinTimer();
  }

  timeoutHandler(): (() => void) | null {
    if (this.answeringActive) return () => this.beginVoting();
    if (this.votingActive) return () => this.revealMatchup();
    if (this.revealActive) return () => this.advanceMatchup();
    if (this.lastResults !== null) return () => this.afterResults();
    return null;
  }

  snapshot(): EngineSnapshot {
    const data: QuiplashSnapshot = {
      round: this.round,
      totalRounds: this.totalRounds,
      matchups: this.matchups,
      matchupAuthors: this.matchupAuthors,
      currentMatchupIndex: this.currentMatchupIndex,
      lastResults: this.lastResults,
      votingActive: this.votingActive,
      revealActive: this.revealActive,
      revealed: [...this.revealed],
      answeringActive: this.answeringActive,
      votingElapsedMs: this.votingActive ? this.ctx.now() - this.votingStartedAt : 0,
      eligibleVoterIds: [...this.eligibleVoterIds],
      assignedCount: [...this.assignedCount],
      answeredCount: [...this.answeredCount],
      usedPrompts: [...this.usedPrompts],
      promptSeenBy: [...this.promptSeenBy].map(([prompt, ids]) => [prompt, [...ids]]),
      avoidPrompts: [...this.avoidPrompts],
      customPrompts: [...this.customPrompts],
      candidates: this.candidates,
      audienceVoterIds: [...this.audienceVoters].map(([id, ids]) => [id, [...ids]]),
    };
    return { type: "quiplash", data };
  }

  /** Rebuild a game from `snapshot()`; the room re-arms its phase timer. */
  static restore(
    ctx: EngineContext,
    raw: unknown,
    recordPrompt: (prompt: string) => void = () => {},
  ): QuiplashEngine {
    const data = raw as QuiplashSnapshot;
    const engine = new QuiplashEngine(
      ctx,
      data.totalRounds,
      new Set(data.avoidPrompts),
      recordPrompt,
      data.customPrompts,
    );
    engine.round = data.round;
    engine.matchups = data.matchups;
    engine.matchupAuthors = data.matchupAuthors;
    engine.currentMatchupIndex = data.currentMatchupIndex;
    engine.lastResults = data.lastResults;
    engine.votingActive = data.votingActive;
    engine.revealActive = data.revealActive ?? false;
    engine.revealed = new Map(data.revealed ?? []);
    engine.answeringActive = data.answeringActive;
    engine.votingStartedAt = ctx.now() - data.votingElapsedMs;
    engine.eligibleVoterIds = new Set(data.eligibleVoterIds);
    engine.assignedCount = new Map(data.assignedCount);
    engine.answeredCount = new Map(data.answeredCount);
    engine.usedPrompts = new Set(data.usedPrompts);
    engine.promptSeenBy = new Map(
      data.promptSeenBy.map(([prompt, ids]) => [prompt, new Set(ids)]),
    );
    engine.candidates = data.candidates;
    engine.audienceVoters = new Map(
      (data.audienceVoterIds ?? []).map(([matchupId, ids]) => [matchupId, new Set(ids)]),
    );
    return engine;
  }

  serialize(): EngineView {
    const active = this.matchups[this.currentMatchupIndex];
    return {
      round: this.round,
      totalRounds: this.totalRounds,
      quiplash: {
        currentMatchupIndex: Math.max(0, this.currentMatchupIndex),
        totalMatchups: this.matchups.length,
        activeMatchup: active && this.votingActive
          ? {
              id: active.id,
              prompt: active.prompt,
              answers: active.answers.map(({ answerId, text }) => ({ answerId, text })),
            }
          : null,
        matchupReveal: active && this.revealActive
          ? { id: active.id, ...this.resultOf(active) }
          : null,
        lastResults: this.lastResults,
      },
    };
  }

  dispose(): void {
    this.answeringActive = false;
    this.votingActive = false;
    this.revealActive = false;
    this.clearVoteMinTimer();
  }
}
