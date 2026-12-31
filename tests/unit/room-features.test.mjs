import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_CUSTOM_PROMPTS,
  MAX_CUSTOM_QUESTIONS,
  MAX_PLAYERS,
  MAX_PROMPT_LEN,
} from '../../shared/src/index.ts';
import { Room } from '../../server/src/room.ts';
import { makeRoom } from '../helpers/room.mjs';

function seated(count, options = {}) {
  const h = makeRoom(options);
  const host = h.room.addHost('host-socket');
  const players = Array.from({ length: count }, (_, i) =>
    h.room.addPlayer(`p${i + 1}-socket`, `P${i + 1}`, 'fox')
  );
  return { ...h, host, players };
}

// ---- pause ----

test('pausing freezes the phase clock and resuming restores exactly what was left', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = seated(3);
  h.room.start('trivia', 3);
  h.advance(5_000);
  assert.equal(h.room.pause(), null);
  let state = await h.state();
  assert.equal(state.phaseEndsAt, null, 'a paused phase has no deadline');
  assert.equal(state.pausedRemainingMs, 15_000);
  assert.equal(h.room.pause(), 'invalid_phase', 'already paused');

  // A long pause: the timer must not fire behind the frozen clock.
  h.advance(60_000);
  t.mock.timers.tick(60_000);
  assert.equal((await h.state()).phase, 'answering');

  assert.equal(h.room.resume(), null);
  state = await h.state();
  assert.equal(state.pausedRemainingMs, null);
  assert.equal(state.phaseEndsAt - state.serverNow, 15_000);
  h.advance(15_000);
  t.mock.timers.tick(15_000);
  assert.equal((await h.state()).phase, 'results', 'the question ends on the restored clock');
  h.dispose();
});

test('a pause is never counted against trivia answer speed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = seated(3);
  h.room.start('trivia', 3);
  const question = (await h.state()).trivia.question;
  h.advance(2_000);
  h.room.pause();
  h.advance(30_000);
  h.room.resume();
  const correct = h.room.engine.questions[0].correctIndex;
  for (const [index, player] of h.players.entries()) {
    h.room.submitTriviaAnswer(player.playerId, question.id, index === 0 ? correct : (correct + 1) % 4);
  }
  const reveal = (await h.state()).trivia.reveal;
  const fast = reveal.pointsThisRound.find((p) => p.playerId === h.players[0].playerId);
  // 2 of 20 seconds used: base 500 + 90% of the 500 speed bonus.
  assert.equal(fast.points, 950);
  h.dispose();
});

test('a paused game does not advance when players drop, and re-checks on resume', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = seated(3);
  h.room.start('trivia', 3);
  const question = (await h.state()).trivia.question;
  h.room.submitTriviaAnswer(h.players[0].playerId, question.id, 0);
  h.room.submitTriviaAnswer(h.players[1].playerId, question.id, 0);
  h.room.pause();
  h.room.handleDisconnect('p3-socket');
  assert.equal((await h.state()).phase, 'answering', 'nothing moves while frozen');
  h.room.resume();
  assert.equal((await h.state()).phase, 'results', 'everyone still here has answered');
  h.dispose();
});

test('skipping ahead ends a pause and starts the next phase live', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = seated(3);
  h.room.start('trivia', 3);
  h.room.pause();
  assert.equal(h.room.next(), null);
  const state = await h.state();
  assert.equal(state.phase, 'results');
  assert.equal(state.pausedRemainingMs, null);
  assert.notEqual(state.phaseEndsAt, null);
  assert.equal(h.room.isPaused(), false);
  h.dispose();
});

test('there is nothing to pause without a running clock', () => {
  const h = seated(3);
  assert.equal(h.room.pause(), 'invalid_phase', 'the lobby has no timer');
  assert.equal(h.room.resume(), 'invalid_phase');
  h.dispose();
});

// ---- session standings ----

test('finished games bank into session standings, ties sharing the win', async () => {
  const h = seated(3);
  h.room.start('trivia', 3);
  const scores = [300, 300, 100];
  const players = h.room.realPlayers;
  players.forEach((player, i) => { player.score = scores[i]; });
  h.room.endGame();
  let state = await h.state();
  assert.equal(state.gamesPlayed, 1);
  assert.deepEqual(state.players.map((p) => p.sessionScore), [300, 300, 100]);
  assert.deepEqual(state.players.map((p) => p.wins), [1, 1, 0]);

  h.room.returnToLobby();
  h.room.start('trivia', 3);
  state = await h.state();
  assert.deepEqual(state.players.map((p) => p.score), [0, 0, 0], 'each game starts fresh');
  h.room.realPlayers[2].score = 900;
  h.room.endGame();
  state = await h.state();
  assert.equal(state.gamesPlayed, 2);
  assert.deepEqual(state.players.map((p) => p.sessionScore), [300, 300, 1_000]);
  assert.deepEqual(state.players.map((p) => p.wins), [1, 1, 1]);
  h.dispose();
});

test('a scoreless game is played but crowns nobody', async () => {
  const h = seated(3);
  h.room.start('quiplash', 1);
  h.room.endGame();
  const state = await h.state();
  assert.equal(state.gamesPlayed, 1);
  assert.ok(state.players.every((p) => p.wins === 0));
  h.dispose();
});

// ---- seats ----

test('the host can bench a player, and a benched player stays benched at start', async () => {
  const h = seated(4);
  const benched = h.players[3].playerId;
  assert.equal(h.room.setSeat(benched, true), null);
  let state = await h.state();
  assert.equal(state.players.length, 3);
  assert.ok(state.audience.some((a) => a.id === benched));

  assert.equal(h.room.start('trivia', 3), null);
  state = await h.state();
  assert.ok(state.audience.some((a) => a.id === benched), 'start must not re-promote them');
  assert.equal(h.room.setSeat(benched, false), 'invalid_phase', 'seating is a lobby action');

  h.room.returnToLobby();
  assert.equal(h.room.setSeat(benched, false), null);
  state = await h.state();
  assert.equal(state.players.length, 4);
  h.dispose();
});

test('seat changes respect capacity and refuse the host', () => {
  const h = seated(MAX_PLAYERS);
  const spectator = h.room.addPlayer('a1-socket', 'A1', 'cat', true);
  assert.equal(h.room.setSeat(spectator.playerId, false), 'room_full');
  assert.equal(h.room.setSeat(h.host.playerId, true), 'invalid_target');
  assert.equal(h.room.setSeat('nobody', true), 'invalid_target');
  assert.equal(h.room.setSeat(spectator.playerId, true), null, 'a no-op is not an error');
  h.dispose();
});

test('a stand-in controller may pause but never reseat people or load prompts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = seated(3, { controllerFailoverMs: 1_000 });
  h.room.handleDisconnect('host-socket');
  h.advance(1_001);
  t.mock.timers.tick(1_001);
  const controller = (await h.state()).controllerPlayerId;
  assert.equal(controller, h.players[0].playerId);
  assert.equal(h.room.can(controller, 'pause'), true);
  assert.equal(h.room.can(controller, 'seat'), false);
  assert.equal(h.room.can(controller, 'content'), false);
  h.dispose();
});

// ---- custom prompts ----

test('custom prompts are sanitized, de-duplicated and bounded', async () => {
  const h = seated(3);
  const long = 'x'.repeat(MAX_PROMPT_LEN + 20);
  const result = h.room.setCustomPrompts([
    '  The worst   pizza topping  ',
    'the WORST pizza topping',
    '',
    '‮flipped‬ text',
    42,
    long,
  ]);
  assert.deepEqual(result, { count: 3 });
  assert.equal((await h.state()).customPromptCount, 3);
  assert.equal(h.room.customPrompts[1], 'flipped text', 'bidi controls are stripped');
  assert.equal(h.room.customPrompts[2].length, MAX_PROMPT_LEN);

  assert.deepEqual(h.room.setCustomPrompts('nope'), { error: 'invalid_prompts' });
  assert.deepEqual(
    h.room.setCustomPrompts(Array.from({ length: MAX_CUSTOM_PROMPTS + 1 }, (_, i) => `p${i}`)),
    { error: 'invalid_prompts' },
  );
  assert.deepEqual(h.room.setCustomPrompts([]), { count: 0 });
  h.dispose();
});

test('a quiplash game plays the custom pack before the built-in prompts', async () => {
  const h = seated(3);
  const pack = ['Custom one', 'Custom two', 'Custom three'];
  h.room.setCustomPrompts(pack);
  h.room.start('quiplash', 1);
  await h.state();
  const handed = new Set();
  for (const assignment of h.assignments.values()) {
    for (const prompt of assignment.prompts) handed.add(prompt.prompt);
  }
  assert.deepEqual([...handed].sort(), [...pack].sort(), 'three matchups, three custom prompts');
  assert.deepEqual(h.room.setCustomPrompts(['x']), { error: 'invalid_phase' });
  h.dispose();
});

// ---- highlights ----

test('the scoreboard shows the most-voted answers of the game', async () => {
  const h = seated(3);
  h.room.start('quiplash', 1);
  await h.state();
  const byPlayer = new Map(h.players.map((p) => [p.playerId, `${p.playerId.slice(0, 4)}`]));
  for (const player of h.players) {
    const socket = [...h.assignments.keys()].find((s) => h.room.pidForSocket(s) === player.playerId);
    for (const prompt of h.assignments.get(socket).prompts) {
      h.room.submitAnswer(player.playerId, prompt.matchupId, `answer by ${byPlayer.get(player.playerId)} ${prompt.matchupId.slice(0, 4)}`);
    }
  }
  let state = await h.state();
  assert.equal(state.phase, 'voting');
  // Every voter picks the first answer on screen until the round ends.
  for (let guard = 0; guard < 10 && state.phase === 'voting'; guard += 1) {
    const matchup = state.quiplash.activeMatchup;
    for (const player of h.players) {
      const first = matchup.answers[0].answerId;
      h.room.submitVote(player.playerId, matchup.id, first);
    }
    h.room.next();
    state = await h.state();
    // Closing a vote shows its outcome first; skipping that opens the next one.
    assert.equal(state.quiplash.activeMatchup, null);
    assert.equal(state.quiplash.matchupReveal.id, matchup.id);
    h.room.next();
    state = await h.state();
  }
  assert.equal(state.phase, 'results');
  const results = state.quiplash.lastResults;
  const winner = results[0].answers.find((a) => a.votes > 0);
  assert.equal(winner.voters.length, winner.votes, 'every vote is credited to a voter');
  assert.ok(winner.voters.every((v) => typeof v.name === 'string' && typeof v.avatar === 'string'));

  h.room.endGame();
  state = await h.state();
  assert.ok(state.highlights.length > 0 && state.highlights.length <= 3);
  assert.equal(state.highlights[0].kind, 'quip');
  assert.ok(state.highlights[0].votes >= state.highlights.at(-1).votes, 'best first');
  h.room.returnToLobby();
  assert.equal((await h.state()).highlights, null, 'highlights belong to the scoreboard');
  h.dispose();
});

// ---- restart snapshots ----

test('a snapshot rebuilds a room mid-game that players can resume into', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = seated(3, { restoreGraceMs: 10_000 });
  h.room.setCustomPrompts(['Snapshot prompt']);
  h.room.start('quiplash', 2);
  await h.state();
  const [first] = h.players;
  const firstSocket = 'p1-socket';
  const matchupId = h.assignments.get(firstSocket).prompts[0].matchupId;
  assert.equal(h.room.submitAnswer(first.playerId, matchupId, 'saved answer'), true);
  h.advance(20_000);
  const before = await h.state();

  const snapshot = JSON.parse(JSON.stringify(h.room.toSnapshot()));
  assert.equal(snapshot.remainingMs, 40_000);
  assert.ok(!JSON.stringify(snapshot).includes(first.resumeToken), 'tokens are stored hashed');

  const states = [];
  const assignments = new Map();
  let wall = 1_800_000_000_000;
  const restored = Room.fromSnapshot(
    snapshot,
    (state) => states.push(state),
    (socketId, assignment) => assignments.set(socketId, assignment),
    { restoreGraceMs: 10_000, wallNow: () => wall, monotonicNow: () => 5_000 },
  );
  restored.emit();
  await Promise.resolve();
  let state = states.at(-1);
  assert.equal(state.phase, 'answering');
  assert.equal(state.round, before.round);
  assert.equal(state.customPromptCount, 1);
  assert.ok(state.players.every((p) => !p.connected), 'every socket died with the old process');
  assert.equal(state.phaseEndsAt - wall, 50_000, 'what was left, plus the grace period');
  assert.ok(state.phaseId > before.phaseId, 'commands composed before the restart are stale');

  const resumed = restored.rejoin(first.resumeToken, 'new-socket');
  assert.ok(resumed, 'the stored resume token still works');
  restored.resendAssignment(resumed.playerId);
  const assignment = assignments.get('new-socket');
  assert.equal(
    assignment.prompts.find((p) => p.matchupId === matchupId).submitted,
    true,
    'the answer written before the restart survived',
  );
  assert.equal(restored.rejoin(first.resumeToken, 'replay'), null, 'and rotated as usual');

  // The re-armed timer drives the game on.
  wall += 50_000;
  t.mock.timers.tick(50_000);
  await Promise.resolve();
  state = states.at(-1);
  assert.notEqual(state.phase, 'answering');
  restored.dispose();
  h.dispose();
});

test('a paused game comes back paused, and a lobby comes back as a lobby', async () => {
  const h = seated(3);
  h.room.start('bluff', 2);
  h.room.pause();
  const paused = Room.fromSnapshot(
    JSON.parse(JSON.stringify(h.room.toSnapshot())),
    () => {},
    () => {},
  );
  assert.equal(paused.isPaused(), true);
  assert.equal(paused.resume(), null);
  paused.dispose();
  h.dispose();

  const lobby = seated(3);
  const back = Room.fromSnapshot(JSON.parse(JSON.stringify(lobby.room.toSnapshot())), () => {}, () => {});
  assert.equal(back.inLobby(), true);
  assert.throws(
    () => Room.fromSnapshot({ ...lobby.room.toSnapshot(), version: 99 }, () => {}, () => {}),
    /unsupported room snapshot version/,
  );
  back.dispose();
  lobby.dispose();
});

test('a corrupt stored resume hash cannot break rejoin for the rest of the room', () => {
  const h = seated(3);
  const [first, second] = h.players;
  const snapshot = JSON.parse(JSON.stringify(h.room.toSnapshot()));
  // The host's entry is first in the map, so every lookup would compare
  // against it before reaching anyone else's.
  const hostEntry = snapshot.sessionSecrets.find(([id]) => id === h.host.playerId);
  hostEntry[1] = 'abcd';

  const restored = Room.fromSnapshot(snapshot, () => {}, () => {});
  assert.ok(restored.rejoin(second.resumeToken, 'second-socket'), 'an intact hash still resumes');
  assert.equal(restored.rejoin(h.host.resumeToken, 'host-socket'), null, 'the damaged one cannot');
  assert.ok(restored.rejoin(first.resumeToken, 'first-socket'));
  restored.dispose();
  h.dispose();
});

// ---- host-written trivia questions ----

const packLine = (n) => `Question ${n}? | Right ${n} | Wrong A${n} | Wrong B${n} | Wrong C${n}`;

test('a custom question pack is lobby-only, bounded, and reported as a count', async () => {
  const h = seated(3);
  assert.deepEqual(h.room.setCustomQuestions([packLine(1), 'not playable', packLine(2)]), { count: 2 });
  assert.equal((await h.state()).customQuestionCount, 2);

  assert.deepEqual(h.room.setCustomQuestions('nope'), { error: 'invalid_questions' });
  assert.deepEqual(
    h.room.setCustomQuestions(Array.from({ length: MAX_CUSTOM_QUESTIONS + 1 }, (_, i) => packLine(i))),
    { error: 'invalid_questions' },
  );
  assert.equal((await h.state()).customQuestionCount, 2, 'a refused pack changes nothing');

  assert.deepEqual(h.room.setCustomQuestions([]), { count: 0 }, 'an empty list clears the pack');

  h.room.setCustomQuestions([packLine(1)]);
  h.room.start('trivia', 3);
  assert.deepEqual(h.room.setCustomQuestions([packLine(9)]), { error: 'invalid_phase' });
  h.dispose();
});

test('trivia and bluff play the host\'s questions before the built-in ones', () => {
  for (const mode of ['trivia', 'bluff']) {
    const h = seated(3);
    h.room.setCustomQuestions([packLine(1), packLine(2)]);
    h.room.start(mode, mode === 'trivia' ? 4 : 3);
    const { questions } = h.room.toSnapshot().engine.data;
    const texts = questions.map((question) => question.text);
    assert.deepEqual(new Set(texts.slice(0, 2)), new Set(['Question 1?', 'Question 2?']), mode);
    assert.equal(new Set(texts).size, texts.length, `${mode}: no question twice`);
    h.dispose();
  }
});

test('a custom question keeps its right answer through the shuffle', () => {
  const h = seated(3);
  h.room.setCustomQuestions([packLine(1)]);
  h.room.start('trivia', 3);
  const custom = h.room.toSnapshot().engine.data.questions.find((q) => q.text === 'Question 1?');
  assert.deepEqual([...custom.options].sort(), ['Right 1', 'Wrong A1', 'Wrong B1', 'Wrong C1']);
  assert.equal(custom.options[custom.correctIndex], 'Right 1');
  h.dispose();

  const bluff = seated(3);
  bluff.room.setCustomQuestions([packLine(1)]);
  bluff.room.start('bluff', 2);
  const truth = bluff.room.toSnapshot().engine.data.questions.find((q) => q.text === 'Question 1?');
  assert.equal(truth.truth, 'Right 1');
  assert.deepEqual([...truth.decoys].sort(), ['Wrong A1', 'Wrong B1', 'Wrong C1']);
  bluff.dispose();
});

test('the pack survives a restart, and a snapshot from before packs existed still restores', () => {
  const h = seated(3);
  h.room.setCustomQuestions([packLine(1), packLine(2)]);
  const snapshot = JSON.parse(JSON.stringify(h.room.toSnapshot()));
  assert.equal(snapshot.customQuestions.length, 2);

  const restored = Room.fromSnapshot(snapshot, () => {}, () => {});
  // Everyone comes back offline; resuming is what lets the game start again.
  h.players.forEach((player, index) => restored.rejoin(player.resumeToken, `back-${index}`));
  restored.start('trivia', 3);
  const first = restored.toSnapshot().engine.data.questions.slice(0, 2).map((q) => q.text);
  assert.deepEqual(new Set(first), new Set(['Question 1?', 'Question 2?']));
  restored.dispose();

  const legacy = { ...snapshot };
  delete legacy.customQuestions;
  const old = Room.fromSnapshot(legacy, () => {}, () => {});
  assert.deepEqual(old.setCustomQuestions([]), { count: 0 });
  old.dispose();
  h.dispose();
});

/** A trivia game saved with everyone online, rebuilt as after a restart. */
async function restoredTrivia(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = seated(3);
  h.room.start('trivia', 3);
  await h.state();
  const states = [];
  const restored = Room.fromSnapshot(
    JSON.parse(JSON.stringify(h.room.toSnapshot())),
    (state) => states.push(state),
    () => {},
    { restoreGraceMs: 10_000 },
  );
  restored.rejoin(h.players[0].resumeToken, 'p1-back');
  restored.emit();
  await Promise.resolve();
  const { question } = states.at(-1).trivia;
  const phase = async () => {
    await Promise.resolve();
    return states.at(-1).phase;
  };
  return { h, restored, question, phase, dispose() { restored.dispose(); h.dispose(); } };
}

test('after a restart the first player back does not finish the phase alone', async (t) => {
  const r = await restoredTrivia(t);
  const [first, second, third] = r.h.players;

  assert.equal(r.restored.submitTriviaAnswer(first.playerId, r.question.id, 0), true);
  assert.equal(await r.phase(), 'answering', 'the others are still reconnecting');

  r.restored.rejoin(second.resumeToken, 'p2-back');
  r.restored.rejoin(third.resumeToken, 'p3-back');
  assert.equal(r.restored.submitTriviaAnswer(second.playerId, r.question.id, 0), true);
  assert.equal(await r.phase(), 'answering');
  assert.equal(r.restored.submitTriviaAnswer(third.playerId, r.question.id, 0), true);
  assert.equal(await r.phase(), 'results', 'everyone is back and done');
  r.dispose();
});

test('players who never come back after a restart stop holding the phase', async (t) => {
  const r = await restoredTrivia(t);
  r.restored.submitTriviaAnswer(r.h.players[0].playerId, r.question.id, 0);
  assert.equal(await r.phase(), 'answering');

  t.mock.timers.tick(10_000);
  assert.equal(await r.phase(), 'results');
  r.dispose();
});

test('a vote that was complete before a restart closes once everyone is back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = seated(3);
  h.room.start('quiplash', 1);
  for (const { playerId } of h.players) {
    for (const { matchupId } of h.room.engine.currentAssignment(playerId).prompts) {
      h.room.submitAnswer(playerId, matchupId, `answer ${playerId}`);
    }
  }
  const { activeMatchup } = (await h.state()).quiplash;
  // Inside the minimum display time, so only a short timer stands between the
  // last vote and the reveal, and a snapshot does not carry it.
  for (const { playerId } of h.players) {
    h.room.submitVote(playerId, activeMatchup.id, activeMatchup.answers[0].answerId);
  }
  const states = [];
  let now = 0;
  const restored = Room.fromSnapshot(
    JSON.parse(JSON.stringify(h.room.toSnapshot())),
    (state) => states.push(state),
    () => {},
    { restoreGraceMs: 10_000, monotonicNow: () => now },
  );
  h.players.forEach(({ resumeToken }, i) => restored.rejoin(resumeToken, `p${i}-back`));
  now += 3_000;
  t.mock.timers.tick(3_000);
  restored.emit();
  await Promise.resolve();
  assert.equal(states.at(-1).quiplash.matchupReveal?.id, activeMatchup.id);
  restored.dispose();
  h.dispose();
});
