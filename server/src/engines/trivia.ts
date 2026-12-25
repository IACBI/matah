import { randomUUID } from "node:crypto";
import {
  TRIVIA_FINAL_MULTIPLIER,
  TRIVIA_QUESTIONS,
} from "../../../shared/src/index.js";
import type { TriviaView } from "../../../shared/src/index.js";
import type {
  EngineContext,
  EngineSnapshot,
  EngineView,
  GameEngine,
} from "../engine.js";
import { pickTrivia, type TriviaQuestion } from "../content/trivia.js";
import { sample } from "../util.js";

const QUESTION_SECONDS = 20;
const RESULTS_SECONDS = 7;
const BASE_POINTS = 500;
const SPEED_BONUS = 500;
const STREAK_BONUS = 100;

interface LoadedQuestion extends TriviaQuestion {
  id: string;
}

interface PlayerAnswer {
  optionIndex: number;
  elapsedMs: number;
}

/** Everything `TriviaEngine` needs to be rebuilt after a restart. */
interface TriviaSnapshot {
  questionCount: number;
  avoidQuestions: string[];
  questions: LoadedQuestion[];
  index: number;
  questionElapsedMs: number;
  answers: [string, PlayerAnswer][];
  revealed: boolean;
  lastReveal: NonNullable<TriviaView["reveal"]> | null;
}

export class TriviaEngine implements GameEngine {
  readonly type = "trivia" as const;

  private questions: LoadedQuestion[] = [];
  private index = 0;
  private questionStart = 0;
  private answers = new Map<string, PlayerAnswer>();
  private revealed = false;
  private lastReveal: NonNullable<TriviaView["reveal"]> | null = null;

  constructor(
    private ctx: EngineContext,
    private questionCount = TRIVIA_QUESTIONS,
    private avoidQuestions: ReadonlySet<string> = new Set(),
    private recordQuestion: (question: string) => void = () => {},
    private customQuestions: readonly TriviaQuestion[] = [],
  ) {}

  start(): void {
    this.questions = pickTrivia(
      this.ctx.language,
      this.questionCount,
      this.avoidQuestions,
      this.customQuestions,
    ).map((q) => {
      this.recordQuestion(q.text);
      const order = sample(q.options.map((_, index) => index), q.options.length);
      return {
        id: randomUUID(),
        text: q.text,
        options: order.map((originalIndex) => q.options[originalIndex]),
        correctIndex: order.indexOf(q.correctIndex),
      };
    });
    this.index = 0;
    this.beginQuestion();
  }

  private beginQuestion(): void {
    this.answers.clear();
    this.revealed = false;
    this.lastReveal = null;
    this.questionStart = this.ctx.now();
    this.ctx.resetFlags();
    this.ctx.setPhase("answering", QUESTION_SECONDS, () => this.reveal());
  }

  handleTriviaAnswer(
    playerId: string,
    questionId: string,
    optionIndex: number
  ): boolean {
    if (this.revealed) return false;
    const q = this.questions[this.index];
    if (!q || q.id !== questionId) return false;
    const player = this.ctx.getPlayer(playerId);
    if (!player) return false;
    if (this.answers.has(playerId)) return false; // locked in
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= q.options.length)
      return false;

    this.answers.set(playerId, {
      optionIndex,
      elapsedMs: Math.max(
        0,
        Math.min(QUESTION_SECONDS * 1000, this.ctx.now() - this.questionStart)
      ),
    });
    player.hasSubmitted = true;
    this.ctx.emit();

    // Reveal as soon as every connected player has answered; disconnected
    // players are skipped rather than stalling the question until the timer.
    if (this.ctx.players().every((p) => this.ctx.isAway(p) || p.hasSubmitted))
      this.reveal();
    return true;
  }

  /** A participant was kicked: drop their pending answer, then re-check. */
  handlePlayerRemoved(playerId: string): void {
    this.answers.delete(playerId);
    this.handlePlayerDisconnect();
  }

  /** Re-check completion when a player drops (see GameEngine). */
  handlePlayerDisconnect(): void {
    if (this.revealed) return;
    // Never fast-forward an abandoned room; the idle sweep will reclaim it.
    if (!this.ctx.players().some((p) => p.connected)) return;
    if (this.ctx.players().every((p) => this.ctx.isAway(p) || p.hasSubmitted))
      this.reveal();
  }

  private reveal(): void {
    if (this.revealed) return;
    this.revealed = true;
    const q = this.questions[this.index];
    const isLast = this.index >= this.questions.length - 1;
    const counts = new Array(q.options.length).fill(0);
    const pointsThisRound: {
      playerId: string;
      playerName: string;
      points: number;
    }[] = [];

    for (const player of this.ctx.players()) {
      const ans = this.answers.get(player.id);
      if (ans) counts[ans.optionIndex] += 1;

      let points = 0;
      if (ans && ans.optionIndex === q.correctIndex) {
        const timeRatio = Math.max(
          0,
          Math.min(1, 1 - ans.elapsedMs / (QUESTION_SECONDS * 1000))
        );
        player.streak += 1;
        points =
          BASE_POINTS +
          Math.round(SPEED_BONUS * timeRatio) +
          (player.streak - 1) * STREAK_BONUS;
        // The final question is worth double — comebacks stay possible.
        if (isLast) points *= TRIVIA_FINAL_MULTIPLIER;
      } else {
        player.streak = 0;
      }
      if (points > 0) this.ctx.award(player.id, points);
      pointsThisRound.push({
        playerId: player.id,
        playerName: player.name,
        points,
      });
    }

    this.lastReveal = {
      correctIndex: q.correctIndex,
      counts,
      pointsThisRound: pointsThisRound.sort((a, b) => b.points - a.points),
    };

    this.ctx.setPhase("results", RESULTS_SECONDS, () => this.afterReveal());
  }

  private afterReveal(): void {
    if (this.index >= this.questions.length - 1) {
      this.ctx.toScoreboard(15);
    } else {
      this.index += 1;
      this.beginQuestion();
    }
  }

  timeoutHandler(): (() => void) | null {
    if (this.questions.length === 0) return null;
    return this.revealed ? () => this.afterReveal() : () => this.reveal();
  }

  snapshot(): EngineSnapshot {
    const data: TriviaSnapshot = {
      questionCount: this.questionCount,
      avoidQuestions: [...this.avoidQuestions],
      questions: this.questions,
      index: this.index,
      questionElapsedMs: this.ctx.now() - this.questionStart,
      answers: [...this.answers],
      revealed: this.revealed,
      lastReveal: this.lastReveal,
    };
    return { type: "trivia", data };
  }

  /** Rebuild a game from `snapshot()`; the room re-arms its phase timer. */
  static restore(
    ctx: EngineContext,
    raw: unknown,
    recordQuestion: (question: string) => void = () => {},
  ): TriviaEngine {
    const data = raw as TriviaSnapshot;
    const engine = new TriviaEngine(
      ctx,
      data.questionCount,
      new Set(data.avoidQuestions),
      recordQuestion,
    );
    engine.questions = data.questions;
    engine.index = data.index;
    engine.questionStart = ctx.now() - data.questionElapsedMs;
    engine.answers = new Map(data.answers);
    engine.revealed = data.revealed;
    engine.lastReveal = data.lastReveal;
    return engine;
  }

  serialize(): EngineView {
    const q = this.questions[this.index];
    return {
      round: this.index + 1,
      totalRounds: this.questions.length,
      trivia: {
        questionIndex: this.index,
        totalQuestions: this.questions.length,
        question: q ? { id: q.id, text: q.text, options: q.options } : null,
        reveal: this.revealed ? this.lastReveal : null,
      },
    };
  }

  dispose(): void {
    this.revealed = true;
    this.answers.clear();
  }
}
