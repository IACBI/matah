// When each beat of a reveal lands, in seconds after the screen appears. The
// views turn these into animation delays and useHostSounds plays its cues on
// them, so picture and sound cannot drift apart.

/** Quiplash matchup: voters land one by one, then the points and the stamp. */
export const VOTER_START = 0.5;
export const VOTER_STEP = 0.14;
export const verdictAt = (votes: number) =>
  VOTER_START + Math.min(votes, 12) * VOTER_STEP + 0.35;

/** Trivia: a held breath before the right answer lights up. */
export const TRIVIA_REVEAL = 0.9;

/** Bluff: lies are exposed one at a time, and the truth after a pause. */
export const LIE_STEP = 0.4;
export const truthAt = (lies: number) => lies * LIE_STEP + 0.6;

/** Scoreboard: last place first, with a longer wait for the winner. */
const ROW_STEP = 0.3;
const WINNER_PAUSE = 0.9;
export function rowAt(index: number, rank: number, total: number): number {
  return 0.3 + (total - 1 - index) * ROW_STEP + (rank === 0 ? WINNER_PAUSE : 0);
}
export const winnerAt = (total: number) => rowAt(0, 0, total);
