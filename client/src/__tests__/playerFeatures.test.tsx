import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const emitAck = vi.fn();
vi.mock('../socket', () => ({
  socket: { on: vi.fn(), off: vi.fn() },
  emitAck: (...args: unknown[]) => emitAck(...args),
}));
vi.mock('../sound', () => ({
  setMusic: vi.fn(),
  cancelPendingSfx: vi.fn(),
  playSfx: vi.fn(),
  haptic: vi.fn(),
  setMuted: vi.fn(),
  isMuted: vi.fn(() => false),
}));

import type { BluffView, PlayerAssignment, RoomState } from '../../../shared/src/index';
import { translate } from '../i18n/translations';
import { PlayerScreen } from '../views/PlayerScreen';
import { player, renderApp, roomState } from './helpers';

const ME = 'me';
const QUESTION = { id: 'q1', text: 'What is the capital of Canada?' };

function playerScreen(
  state: RoomState,
  assignment: PlayerAssignment | null = null,
  secondsLeft: number | null = null,
) {
  return (
    <PlayerScreen
      code="ABCD"
      myPlayerId={ME}
      state={state}
      assignment={assignment}
      secondsLeft={secondsLeft}
      connected
      leaving={false}
      onLeave={vi.fn().mockResolvedValue(undefined)}
    />
  );
}

function renderPlayer(state: RoomState, assignment: PlayerAssignment | null = null) {
  return renderApp(playerScreen(state, assignment));
}

function bluffState(phase: RoomState['phase'], bluff: Partial<BluffView>, overrides: Partial<RoomState> = {}) {
  return roomState({
    phase,
    gameType: 'bluff',
    players: [player(ME), player('p2'), player('p3')],
    bluff: { questionIndex: 0, totalQuestions: 4, question: QUESTION, options: null, reveal: null, ...bluff },
    ...overrides,
  });
}

const OPTIONS = [
  { optionId: 'truth', text: 'Ottawa' },
  { optionId: 'mine', text: 'Maple City' },
  { optionId: 'theirs', text: 'Moose Town' },
];

function bluffAssignment(bluff: Partial<NonNullable<PlayerAssignment['bluff']>>): PlayerAssignment {
  return {
    prompts: [],
    votedMatchupId: null,
    bluff: { questionId: QUESTION.id, submitted: false, ownOptionIds: [], pickedOptionId: null, ...bluff },
  };
}

beforeEach(() => {
  emitAck.mockReset();
  emitAck.mockResolvedValue({ ok: true, data: null });
});

describe('PlayerScreen bluff', () => {
  it('sends a lie and then waits', async () => {
    const user = userEvent.setup();
    renderPlayer(bluffState('answering', {}));
    expect(screen.getByText(QUESTION.text)).not.toBeNull();
    await user.type(screen.getByLabelText(/your lie/i), '  Maple City  ');
    await user.click(screen.getByRole('button', { name: /send/i }));
    expect(emitAck).toHaveBeenCalledWith('bluff:lie', { questionId: 'q1', text: 'Maple City' });
    expect(screen.getByRole('heading').textContent).toMatch(/sent/i);
  });

  it('explains that the real answer cannot be used as a lie', async () => {
    const user = userEvent.setup();
    emitAck.mockResolvedValue({ ok: false, error: 'answer_is_truth' });
    renderPlayer(bluffState('answering', {}));
    await user.type(screen.getByLabelText(/your lie/i), 'Ottawa{Enter}');
    expect(screen.getByRole('alert').textContent).toMatch(/real answer/i);
    expect(screen.getByLabelText(/your lie/i)).not.toBeNull();
  });

  it('sends a typed lie once when the clock runs out', async () => {
    const user = userEvent.setup();
    const state = bluffState('answering', {});
    const view = renderApp(playerScreen(state, null, 9));
    await user.type(screen.getByLabelText(/your lie/i), 'Maple City');
    expect(emitAck).not.toHaveBeenCalled();
    emitAck.mockReturnValue(new Promise(() => undefined));
    view.rerender(playerScreen(state, null, 2));
    view.rerender(playerScreen(state, null, 1));
    expect(emitAck).toHaveBeenCalledTimes(1);
    expect(emitAck).toHaveBeenCalledWith('bluff:lie', { questionId: 'q1', text: 'Maple City' });
  });

  it('does not send a lie while the clock is paused', async () => {
    const user = userEvent.setup();
    const state = bluffState('answering', {}, { pausedRemainingMs: 1_000 });
    const view = renderApp(playerScreen(state, null, 9));
    await user.type(screen.getByLabelText(/your lie/i), 'Maple City');
    view.rerender(playerScreen(state, null, 1));
    expect(emitAck).not.toHaveBeenCalled();
  });

  it('remembers a lie sent before a reconnect', () => {
    renderPlayer(bluffState('answering', {}), bluffAssignment({ submitted: true }));
    expect(screen.queryByLabelText(/your lie/i)).toBeNull();
  });

  it('never lets a player pick their own lie', async () => {
    const user = userEvent.setup();
    renderPlayer(bluffState('voting', { options: OPTIONS }), bluffAssignment({ ownOptionIds: ['mine'] }));
    const own = screen.getByRole('button', { name: /Maple City/ }) as HTMLButtonElement;
    expect(own.disabled).toBe(true);
    expect(screen.getByText('Your lie')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: /Ottawa/ }));
    expect(emitAck).toHaveBeenCalledWith('bluff:pick', { questionId: 'q1', optionId: 'truth' });
    expect(screen.getByRole('heading').textContent).toMatch(/locked/i);
  });

  it('keeps the audience waiting while players pick', () => {
    renderPlayer(
      bluffState('voting', { options: OPTIONS }, {
        players: [player('p2'), player('p3'), player('p4')],
        audience: [{ id: ME, name: 'ME', avatar: 'fox', connected: true, hasVoted: false, benched: false }],
      }),
    );
    expect(screen.queryByRole('button', { name: /Ottawa/ })).toBeNull();
    // Spectators only vote in Quiplash, so promising them a vote here is false.
    expect(screen.queryByText(translate('en', 'audienceWaitHint'))).toBeNull();
    expect(screen.getByText(translate('en', 'lookAtTv'))).not.toBeNull();
  });

  const reveal = {
    options: [
      { optionId: 'truth', text: 'Ottawa', isTruth: true, authors: [], pickers: [] },
      { optionId: 'theirs', text: 'Moose Town', isTruth: false, authors: [{ name: 'P2', avatar: 'cat' }], pickers: [] },
    ],
    pointsThisRound: [
      { playerId: ME, playerName: 'ME', points: 500 },
      { playerId: 'p2', playerName: 'P2', points: 0 },
    ],
  };

  it('celebrates finding the truth', async () => {
    renderPlayer(bluffState('results', { reveal }), bluffAssignment({ pickedOptionId: 'truth' }));
    expect(screen.getByRole('heading').textContent).toMatch(/found the truth/i);
    expect(await screen.findByText('+500')).not.toBeNull();
  });

  it('names whose lie fooled the player and shows the truth', () => {
    renderPlayer(
      bluffState('results', { reveal: { ...reveal, pointsThisRound: [] } }),
      bluffAssignment({ pickedOptionId: 'theirs' }),
    );
    expect(screen.getByRole('heading').textContent).toMatch(/fooled/i);
    expect(screen.getByText('Lie by P2')).not.toBeNull();
    expect(screen.getByText('Ottawa')).not.toBeNull();
  });

  it('does not say a player was fooled when they never picked', () => {
    renderPlayer(
      bluffState('results', { reveal: { ...reveal, pointsThisRound: [] } }),
      bluffAssignment({ pickedOptionId: null }),
    );
    expect(screen.getByRole('heading').textContent).toMatch(/time's up/i);
  });
});

describe('PlayerScreen without a host', () => {
  it('says the host is gone and offers a way out of the lobby', () => {
    renderPlayer(roomState({ players: [player(ME)], hostConnected: false }));
    expect(screen.getByRole('heading').textContent).toMatch(/host screen left/i);
    expect(screen.getByRole('button', { name: translate('en', 'exit') })).not.toBeNull();
    expect(screen.queryByText(translate('en', 'waitingStart'))).toBeNull();
  });
});

describe('PlayerScreen pause and endgame', () => {
  it('covers the controls while the game is paused', () => {
    renderPlayer(
      roomState({
        phase: 'answering',
        gameType: 'trivia',
        players: [player(ME), player('p2'), player('p3')],
        pausedRemainingMs: 9_000,
        trivia: {
          questionIndex: 0,
          totalQuestions: 3,
          question: { id: 't1', text: 'Question?', options: ['A1', 'B1', 'C1', 'D1'] },
          reveal: null,
        },
      }),
    );
    expect(screen.getByRole('status').textContent).toMatch(/paused/i);
  });

  it('shows the session total from the second game on, and a share button', () => {
    renderPlayer(
      roomState({
        phase: 'gameover',
        gameType: 'quiplash',
        players: [player(ME, { score: 400, sessionScore: 1_700 }), player('p2'), player('p3')],
        gamesPlayed: 2,
        highlights: [],
      }),
    );
    expect(screen.getByText('Session total: 1700')).not.toBeNull();
    expect(screen.getByRole('button', { name: /share results/i })).not.toBeNull();
  });
});
