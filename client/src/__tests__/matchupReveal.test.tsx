import { screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const playSfx = vi.fn();
const setMusic = vi.fn();
const cancelPendingSfx = vi.fn();
vi.mock('../socket', () => ({
  emitAck: vi.fn().mockResolvedValue({ ok: true, data: null }),
  socket: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../sound', () => ({
  playSfx: (...args: unknown[]) => playSfx(...args),
  setMusic: (...args: unknown[]) => setMusic(...args),
  cancelPendingSfx: () => cancelPendingSfx(),
  haptic: vi.fn(),
  setMuted: vi.fn(),
  isMuted: vi.fn(() => false),
}));
vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,QR') },
}));

import type { MatchupResult, RoomState } from '../../../shared/src/index';
import { HostScreen } from '../views/HostScreen';
import { PlayerScreen } from '../views/PlayerScreen';
import { player, renderApp, roomState } from './helpers';

const PLAYERS = [
  player('p1', { name: 'Ada' }),
  player('p2', { name: 'Kaan' }),
  player('p3', { name: 'Elif' }),
  player('p4', { name: 'Mert' }),
];

function answer(
  playerId: string,
  votes: number,
  overrides: Partial<MatchupResult['answers'][number]> = {},
): MatchupResult['answers'][number] {
  return {
    playerId,
    playerName: PLAYERS.find((p) => p.id === playerId)?.name ?? '',
    text: `Answer of ${playerId}`,
    votes,
    voters: PLAYERS.slice(2, 2 + votes).map(({ id, name, avatar }) => ({ id, name, avatar })),
    pointsAwarded: votes * 250,
    submitBonus: 100,
    isSafety: false,
    ...overrides,
  };
}

function revealState(answers: MatchupResult['answers']): RoomState {
  return roomState({
    phase: 'voting',
    gameType: 'quiplash',
    players: PLAYERS,
    round: 1,
    totalRounds: 3,
    quiplash: {
      currentMatchupIndex: 0,
      totalMatchups: 4,
      activeMatchup: null,
      matchupReveal: { id: 'm1', prompt: 'A terrible superpower', answers },
      lastResults: null,
    },
  });
}

const VOTING = roomState({
  ...revealState([]),
  quiplash: {
    currentMatchupIndex: 0,
    totalMatchups: 4,
    activeMatchup: {
      id: 'm1',
      prompt: 'A terrible superpower',
      answers: [
        { answerId: 'a1', text: 'Answer of p1' },
        { answerId: 'a2', text: 'Answer of p2' },
      ],
    },
    matchupReveal: null,
    lastResults: null,
  },
});

function host(state: RoomState, secondsLeft: number | null = null) {
  return (
    <HostScreen
      code="ABCD"
      state={state}
      secondsLeft={secondsLeft}
      connected
      leaving={false}
      onLeave={vi.fn()}
    />
  );
}

function phone(state: RoomState, myPlayerId: string) {
  return (
    <PlayerScreen
      code="ABCD"
      myPlayerId={myPlayerId}
      state={state}
      assignment={null}
      secondsLeft={null}
      connected
      leaving={false}
      onLeave={vi.fn()}
    />
  );
}

beforeEach(() => {
  playSfx.mockClear();
  setMusic.mockClear();
  cancelPendingSfx.mockClear();
});

describe('the TV once a vote closes', () => {
  it('names both authors, their votes and the winner', () => {
    const { container } = renderApp(host(revealState([answer('p1', 1), answer('p2', 0)])));
    expect(container.querySelector('.vs-card.win')?.textContent).toMatch(/Ada.*1 vote\b.*\+250/);
    expect(container.querySelector('.vs-card.lose')?.textContent).toMatch(/Kaan.*0 votes/);
    expect(container.querySelector('.matah-stamp')).toBeNull();
  });

  it('reads the outcome out, and names no voters where there were none', () => {
    const { container } = renderApp(host(revealState([answer('p1', 2), answer('p2', 0)])));
    expect(screen.getByRole('status').textContent).toMatch(/Ada: Answer of p1, 2 votes. Kaan: .*0 votes/);
    expect(container.querySelectorAll('.vs-voters[role="img"]')).toHaveLength(1);
  });

  it('stamps an answer that took every vote', () => {
    const { container } = renderApp(host(revealState([answer('p1', 2), answer('p2', 0)])));
    expect(container.querySelector('.vs-card.win .matah-stamp')).not.toBeNull();
  });

  it('never stamps the answer the game wrote for someone', () => {
    const { container } = renderApp(
      host(revealState([answer('p1', 2, { isSafety: true }), answer('p2', 0)])),
    );
    expect(container.querySelector('.matah-stamp')).toBeNull();
  });
});

describe('the phones once a vote closes', () => {
  it('shows an author how their own answer did', async () => {
    renderApp(phone(revealState([answer('p1', 2), answer('p2', 0)]), 'p1'));
    expect(screen.getByRole('heading', { name: /2 votes/i })).not.toBeNull();
    expect(await screen.findByText('+500')).not.toBeNull();
  });

  it('sends everyone else to the TV, with reactions at hand', () => {
    renderApp(phone(revealState([answer('p1', 2), answer('p2', 0)]), 'p3'));
    expect(screen.getByRole('heading', { name: /results are on the screen/i })).not.toBeNull();
    expect(screen.getAllByRole('button').length).toBeGreaterThan(5);
  });
});

describe('host sound cues', () => {
  it('stays quiet about the state it first loads into', () => {
    renderApp(host(revealState([answer('p1', 2), answer('p2', 0)])));
    expect(playSfx).not.toHaveBeenCalled();
  });

  it('lands the stamp for a sweep and a plain chord otherwise', async () => {
    const sweep = renderApp(host(VOTING));
    sweep.rerender(host(revealState([answer('p1', 2), answer('p2', 0)])));
    await waitFor(() => expect(playSfx).toHaveBeenCalledWith('stamp', expect.any(Number)));
    expect(playSfx).not.toHaveBeenCalledWith('reveal', expect.anything());
    sweep.unmount();
    playSfx.mockClear();

    const split = renderApp(host(VOTING));
    split.rerender(host(revealState([answer('p1', 1), answer('p2', 1)])));
    await waitFor(() => expect(playSfx).toHaveBeenCalledWith('reveal', expect.any(Number)));
    expect(playSfx).not.toHaveBeenCalledWith('stamp', expect.anything());
  });

  it('drops queued cues when the stage changes or the game is paused, and only then', () => {
    const reveal = revealState([answer('p1', 1), answer('p2', 1)]);
    const { rerender } = renderApp(host(reveal));
    rerender(host({ ...reveal }));
    expect(cancelPendingSfx).not.toHaveBeenCalled();
    rerender(host({ ...reveal, pausedRemainingMs: 3_000 }));
    expect(cancelPendingSfx).toHaveBeenCalledTimes(1);
    rerender(host({ ...VOTING, phaseId: 2 }));
    expect(cancelPendingSfx).toHaveBeenCalledTimes(2);
  });

  it('counts down only while somebody can still act', () => {
    const { rerender } = renderApp(host(VOTING, 6));
    rerender(host(VOTING, 5));
    expect(playSfx).toHaveBeenCalledWith('tick');
    playSfx.mockClear();
    rerender(host(revealState([answer('p1', 1), answer('p2', 1)]), 3));
    expect(playSfx).not.toHaveBeenCalledWith('tick');
  });

  it('plays music while answers are written and stops for a pause', () => {
    const writing = roomState({ phase: 'answering', gameType: 'quiplash', players: PLAYERS });
    const { rerender } = renderApp(host(writing));
    expect(setMusic).toHaveBeenLastCalledWith(true);
    rerender(host({ ...writing, pausedRemainingMs: 9_000 }));
    expect(setMusic).toHaveBeenLastCalledWith(false);
  });
});
