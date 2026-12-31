import { useEffect, useRef } from "react";
import type { MatchupResult, RoomState } from "../../shared/src/index";
import { isDeciding } from "./components/Stage";
import { cancelPendingSfx, playSfx, setMusic } from "./sound";
import {
  LIE_STEP,
  rowAt,
  TRIVIA_REVEAL,
  truthAt,
  verdictAt,
  winnerAt,
} from "./timing";

const TICK_FROM_SECONDS = 5;

/** One real answer took every vote, and there was more than one to take. */
export function isSweep(result: MatchupResult): boolean {
  const [first, second] = [...result.answers].sort((a, b) => b.votes - a.votes);
  return !first.isSafety && first.votes >= 2 && (second?.votes ?? 0) === 0;
}

function playReveal(state: RoomState): void {
  if (state.gameType === "trivia") {
    playSfx("roll");
    playSfx("correct", TRIVIA_REVEAL);
  } else if (state.gameType === "bluff" && state.bluff?.reveal) {
    const lies = state.bluff.reveal.options.filter((option) => !option.isTruth).length;
    for (let i = 0; i < lies; i += 1) playSfx("card", i * LIE_STEP);
    playSfx("correct", truthAt(lies));
  } else {
    playSfx("reveal");
  }
}

function playScoreboard(playerCount: number): void {
  for (let index = 1; index < playerCount; index += 1) {
    playSfx("row", rowAt(index, index, playerCount));
  }
  playSfx("roll", Math.max(0, winnerAt(playerCount) - 0.9));
  playSfx("win", winnerAt(playerCount));
}

/** Sound cues for what just changed between two broadcasts. */
function playChanges(before: RoomState, state: RoomState): void {
  if (state.players.length > before.players.length) playSfx("join");

  if (state.phase !== before.phase) {
    if (state.phase === "answering") {
      playSfx(before.phase === "results" ? "matchup" : "start");
    }
    if (state.phase === "voting" && state.gameType !== "quiplash") playSfx("matchup");
    if (state.phase === "results") playReveal(state);
    if (state.phase === "scoreboard") playScoreboard(state.players.length);
  } else {
    if (state.progress.submitted > before.progress.submitted) playSfx("card");
    if (state.progress.voted > before.progress.voted) playSfx("ballot");
  }

  const matchup = state.quiplash?.activeMatchup;
  if (matchup && matchup.id !== before.quiplash?.activeMatchup?.id) playSfx("matchup");

  const reveal = state.quiplash?.matchupReveal;
  if (reveal && reveal.id !== before.quiplash?.matchupReveal?.id) {
    const votes = reveal.answers.reduce((sum, answer) => sum + answer.votes, 0);
    playSfx("roll", Math.max(0, verdictAt(votes) - 0.9));
    playSfx(isSweep(reveal) ? "stamp" : "reveal", verdictAt(votes));
  }
}

/** Everything the host screen plays by itself, driven only by the room state. */
export function useHostSounds(
  state: RoomState | null,
  secondsLeft: number | null,
  connected: boolean,
): void {
  // The first broadcast after a reload describes the present, not a change.
  const previous = useRef<RoomState | null>(null);
  useEffect(() => {
    const before = previous.current;
    if (state && before) {
      // Cues still waiting belong to an animation that is no longer on screen.
      if (state.phaseId !== before.phaseId || state.pausedRemainingMs !== null) cancelPendingSfx();
      playChanges(before, state);
    }
    previous.current = state;
  }, [state]);
  useEffect(() => cancelPendingSfx, []);

  const paused = state?.pausedRemainingMs != null;
  const deciding = state !== null && isDeciding(state);
  useEffect(() => {
    if (!deciding || paused || secondsLeft === null) return;
    if (secondsLeft > 0 && secondsLeft <= TICK_FROM_SECONDS) playSfx("tick");
  }, [deciding, paused, secondsLeft]);

  const musical = connected && state?.phase === "answering" && !paused;
  useEffect(() => {
    if (!musical) return undefined;
    setMusic(true);
    return () => setMusic(false);
  }, [musical]);
}
