import { useCallback, useEffect, useRef, useState } from "react";
import type { MatchupResult, PlayerAssignment, RoomState } from "../../../shared/src/index";
import { MAX_ANSWER_LEN, MAX_LIE_LEN } from "../../../shared/src/index";
import { emitAck } from "../socket";
import { useI18n } from "../i18n";
import { errorKey } from "../i18n/translations";
import { TopBar } from "../components/Controls";
import { ReactionBar } from "../components/Reactions";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Avatar } from "../components/Avatar";
import { ShareButton } from "../components/Results";
import { CountUp, MatahStamp, MyAvatar, TimerBar, Waiting } from "../components/Stage";
import { IconBack, Medal, VerdictRight, VerdictWrong } from "../components/icons";
import { rankOf } from "../share";
import { haptic, playSfx } from "../sound";
import { isSweep } from "../useHostSounds";
import { useWakeLock } from "../useWakeLock";

const OPTION_LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
const DRAFT_PREFIX = "matah.drafts.";

function draftKey(code: string, playerId: string): string {
  return `${DRAFT_PREFIX}${code}.${playerId}`;
}

function readDrafts(code: string, playerId: string): Record<string, string> {
  try {
    const value = JSON.parse(sessionStorage.getItem(draftKey(code, playerId)) ?? "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function writeDrafts(
  code: string,
  playerId: string,
  drafts: Record<string, string>,
): void {
  try {
    if (Object.keys(drafts).length === 0) {
      sessionStorage.removeItem(draftKey(code, playerId));
    } else {
      sessionStorage.setItem(draftKey(code, playerId), JSON.stringify(drafts));
    }
  } catch {
    // Draft persistence is best-effort; in-memory typing remains available.
  }
}

interface Props {
  code: string;
  myPlayerId: string;
  state: RoomState | null;
  assignment: PlayerAssignment | null;
  secondsLeft: number | null;
  connected: boolean;
  /** The client has stopped reconnecting; App shows the way out. */
  unreachable?: boolean;
  leaving: boolean;
  onLeave: () => Promise<void>;
}

export function PlayerScreen({
  code,
  myPlayerId,
  state,
  assignment,
  secondsLeft,
  connected,
  unreachable = false,
  leaving,
  onLeave,
}: Props) {
  const { t } = useI18n();
  const [controlPending, setControlPending] = useState(false);
  const [controlError, setControlError] = useState("");
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const me = state?.players.find((p) => p.id === myPlayerId);
  const audienceMe = state?.audience.find((a) => a.id === myPlayerId);
  const isAudience = !me && !!audienceMe;

  const phase = state?.phase;
  const gameType = state?.gameType;
  useEffect(() => {
    // Depend on the fields, not the whole state object: a fresh object arrives
    // on every broadcast, which made this clear storage dozens of times a round.
    if (phase && (phase !== "answering" || gameType !== "quiplash")) {
      writeDrafts(code, myPlayerId, {});
    }
  }, [code, myPlayerId, phase, gameType]);

  // A phone that locks itself drops its connection, and the round then moves on
  // without that player.
  useWakeLock(connected && !!phase && phase !== "lobby" && phase !== "gameover");

  if (!state) {
    return (
      <div className="screen player center">
        <TopBar />
        <div className="badge warn">
          {connected ? t("joiningRoom") : t("connecting")}
        </div>
      </div>
    );
  }

  const myAvatar = me?.avatar ?? audienceMe?.avatar ?? "";
  const matchupReveal = state.quiplash?.matchupReveal ?? null;
  // The roster arrives in joining order.
  const ranked = [...state.players].sort((a, b) => b.score - a.score);
  const myRank = rankOf(ranked, me?.score ?? 0);

  // Audience can react during voting too; players only when there is nothing to do.
  const showReactions =
    matchupReveal !== null ||
    state.phase === "results" ||
    state.phase === "scoreboard" ||
    state.phase === "gameover" ||
    (state.phase === "voting" && isAudience);

  const leaveGame = () => {
    playSfx("click");
    void onLeave();
  };
  const askLeave = () => {
    const inProgress =
      state.phase !== "lobby" &&
      state.phase !== "gameover" &&
      state.phase !== "scoreboard";
    if (inProgress) setConfirmingLeave(true);
    else leaveGame();
  };

  const control = async (event: "game:rematch" | "game:resume") => {
    if (controlPending) return;
    setControlPending(true);
    setControlError("");
    const result = await emitAck<null>(event, { phaseId: state.phaseId });
    setControlPending(false);
    if (result.ok) playSfx("submit");
    else setControlError(t(errorKey(result.error)));
  };

  return (
    <MyAvatar.Provider value={myAvatar}>
      <main className="screen player">
        <TopBar />
        {!connected && !unreachable && (
          <div className="reconnect-overlay" role="alert">
            <div className="badge warn">{t("reconnecting")}</div>
          </div>
        )}
        {connected && state.pausedRemainingMs !== null && (
          <div className="reconnect-overlay paused-overlay">
            <div className="badge warn" role="status">
              {t("pausedHint")}
            </div>
            {/* The host paused and left: without this the room could never go on. */}
            {state.controllerPlayerId === myPlayerId && !isAudience && (
              <button
                className="btn primary"
                onClick={() => void control("game:resume")}
                disabled={controlPending}
              >
                {t("resume")}
              </button>
            )}
          </div>
        )}
        {confirmingLeave && (
          <ConfirmDialog
            message={t("leaveConfirm")}
            onCancel={() => setConfirmingLeave(false)}
            onConfirm={() => {
              setConfirmingLeave(false);
              leaveGame();
            }}
          />
        )}
        <header className="player-header">
          <button
            className="player-leave"
            onClick={askLeave}
            aria-label={t("leaveRoom")}
            title={t("leaveRoom")}
          >
            <IconBack />
          </button>
          <span className="player-name">
            <Avatar id={myAvatar} className="player-avatar" />{" "}
            {me?.name ?? audienceMe?.name ?? t("you")}
          </span>
          <span className="player-stats">
            {isAudience ? (
              <span className="badge aud">{t("audienceBadge")}</span>
            ) : (
              <span className="player-score">
                {me?.score ?? 0} {t("points")}
              </span>
            )}
            {me && me.streak > 1 && (
              <span className="streak" key={me.streak}>{t("streak", { n: me.streak })}</span>
            )}
            {secondsLeft !== null && <TimerBar state={state} secondsLeft={secondsLeft} />}
          </span>
        </header>

        {state.phase === "lobby" && state.hostConnected && (
          <Waiting title={t("ready")} hint={t("waitingStart")} />
        )}

        {state.phase === "lobby" && !state.hostConnected && (
          <Waiting title={t("hostAwayTitle")} hint={t("hostAwayHint")}>
            <button className="btn ghost" onClick={leaveGame} disabled={leaving}>
              {t("exit")}
            </button>
          </Waiting>
        )}

        {state.phase === "answering" &&
          (isAudience ? (
            <AudienceWaitView canVote={state.gameType === "quiplash"} />
          ) : state.gameType === "quiplash" ? (
            <AnsweringView
              assignment={assignment}
              // A paused clock is frozen, not expiring: auto-submit would only be refused.
              timer={state.pausedRemainingMs === null ? secondsLeft : null}
              code={code}
              playerId={myPlayerId}
            />
          ) : state.gameType === "bluff" ? (
            <BluffWriteView
              state={state}
              assignment={assignment}
              submitted={me?.hasSubmitted}
              timer={state.pausedRemainingMs === null ? secondsLeft : null}
            />
          ) : (
            <TriviaAnswerView state={state} submitted={me?.hasSubmitted} />
          ))}

        {state.phase === "voting" && matchupReveal && (
          <MatchupOutcome key={matchupReveal.id} reveal={matchupReveal} myPlayerId={myPlayerId} />
        )}

        {state.phase === "voting" && state.gameType === "quiplash" && !matchupReveal && (
          // Keyed by matchup: a vote ack for the previous matchup can land after
          // the next one has rendered, and must not mark this one as voted.
          <VotingView
            key={state.quiplash?.activeMatchup?.id ?? ""}
            state={state}
            assignment={assignment}
            myPlayerId={myPlayerId}
          />
        )}

        {state.phase === "voting" &&
          state.gameType === "bluff" &&
          (isAudience ? (
            <AudienceWaitView />
          ) : (
            <BluffPickView state={state} assignment={assignment} voted={me?.hasVoted} />
          ))}

        {state.phase === "results" &&
          state.gameType === "bluff" &&
          (isAudience ? (
            <LookAtTv />
          ) : (
            <BluffPlayerResult state={state} assignment={assignment} myPlayerId={myPlayerId} />
          ))}

        {state.phase === "results" &&
          state.gameType === "trivia" &&
          (isAudience ? (
            <AudienceWaitView />
          ) : (
            <TriviaPlayerResult state={state} myPlayerId={myPlayerId} />
          ))}

        {state.phase === "results" && state.gameType === "quiplash" && (
          <LookAtTv />
        )}

        {(state.phase === "scoreboard" || state.phase === "gameover") && (
          <div className="player-body center fade-in">
            <h1>{t("gameOver")}</h1>
            {me && (
              <>
                {myRank < 3 && me.score > 0 && (
                  <Medal rank={myRank} className="my-medal pop-in" />
                )}
                <p className="big-score">
                  <CountUp value={me.score} />
                </p>
                <p className="hint">{t("youScored")}</p>
                {state.gamesPlayed >= 2 && (
                  <p className="hint session-total">
                    {t("sessionTotal", { n: me.sessionScore })}
                  </p>
                )}
              </>
            )}
            <ShareButton state={state} />
            {state.phase === "gameover" && state.controllerPlayerId === myPlayerId && !isAudience && (
              <>
                <p className="hint">{t("hostGone")}</p>
                <button
                  className="btn primary"
                  onClick={() => void control("game:rematch")}
                  disabled={controlPending}
                >
                  {t("playAgain")}
                </button>
              </>
            )}
            <button className="btn ghost" onClick={() => void onLeave()} disabled={leaving}>
              {t("exit")}
            </button>
            {controlError && (
              <div className="badge error" role="alert">
                {controlError}
              </div>
            )}
          </div>
        )}

        {showReactions && <ReactionBar />}
      </main>
    </MyAvatar.Provider>
  );
}

/** The show is on the TV right now; the phone only points there. */
function LookAtTv() {
  const { t } = useI18n();
  return <Waiting title={t("resultsOnScreen")} hint={t("lookAtTv")} busy={false} />;
}

/** Spectators only get to vote in Quiplash; elsewhere the show is on the TV. */
function AudienceWaitView({ canVote = false }: { canVote?: boolean }) {
  const { t } = useI18n();
  return <Waiting title={t("enjoyShow")} hint={t(canVote ? "audienceWaitHint" : "lookAtTv")} />;
}

/** Quiplash: how your own answer just did, or a nudge to watch the TV. */
function MatchupOutcome({
  reveal,
  myPlayerId,
}: {
  reveal: MatchupResult;
  myPlayerId: string;
}) {
  const { t, lang } = useI18n();
  const mine = reveal.answers.find((answer) => answer.playerId === myPlayerId);
  if (!mine || mine.isSafety) return <LookAtTv />;
  const one = new Intl.PluralRules(lang).select(mine.votes) === "one";
  return (
    <Waiting title={t(one ? "voteUnitOne" : "voteUnit", { n: mine.votes })} busy={false}>
      {mine.pointsAwarded > 0 && (
        <p className="big-score">
          +<CountUp value={mine.pointsAwarded} />
        </p>
      )}
      {mine.votes > 0 && isSweep(reveal) && <MatahStamp delay={0.6} />}
    </Waiting>
  );
}

function AnsweringView({
  assignment,
  timer,
  code,
  playerId,
}: {
  assignment: PlayerAssignment | null;
  timer?: number | null;
  code: string;
  playerId: string;
}) {
  const { t } = useI18n();
  const [answers, setAnswers] = useState<Record<string, string>>(
    () => readDrafts(code, playerId),
  );
  const [sent, setSent] = useState<Record<string, boolean>>({});
  // Per-matchup in-flight flag so sending one prompt doesn't lock the other.
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const answersRef = useRef(answers);
  answersRef.current = answers;
  // Tracks matchups currently being submitted, to dedupe a manual click racing
  // the timer's auto-submit (refs update synchronously, unlike state).
  const inFlight = useRef<Set<string>>(new Set());
  const sentRef = useRef(sent);
  sentRef.current = sent;

  const send = useCallback(
    async (matchupId: string) => {
      const text = answersRef.current[matchupId]?.trim();
      if (!text || sentRef.current[matchupId] || inFlight.current.has(matchupId))
        return;
      inFlight.current.add(matchupId);
      setSending((s) => ({ ...s, [matchupId]: true }));
      setError("");
      const res = await emitAck("answer:submit", { matchupId, text });
      inFlight.current.delete(matchupId);
      setSending((s) => ({ ...s, [matchupId]: false }));
      if (res.ok) {
        playSfx("submit");
        haptic();
        setSent((s) => ({ ...s, [matchupId]: true }));
        setAnswers((current) => {
          const next = { ...current };
          delete next[matchupId];
          return next;
        });
      } else {
        setError(t(errorKey(res.error ?? "submit_failed")));
      }
    },
    [t]
  );

  useEffect(() => {
    if (!assignment) return;
    const activeIds = new Set(assignment.prompts.map((prompt) => prompt.matchupId));
    setSent(Object.fromEntries(
      assignment.prompts.map((prompt) => [prompt.matchupId, prompt.submitted]),
    ));
    setAnswers((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([matchupId]) => activeIds.has(matchupId))
      )
    );
  }, [assignment]);

  // Persist drafts as a side effect of the state settling. Writing inside the
  // setAnswers updater made the updater impure, so StrictMode wrote twice per
  // keystroke.
  useEffect(() => {
    writeDrafts(code, playerId, answers);
  }, [answers, code, playerId]);

  // When the answering clock is almost out, auto-submit any typed-but-unsent
  // drafts so the player's words aren't replaced by a canned safety quip.
  useEffect(() => {
    if (timer === null || timer === undefined || timer > 2 || !assignment) return;
    for (const p of assignment.prompts) {
      if (!sentRef.current[p.matchupId] && answersRef.current[p.matchupId]?.trim()) {
        void send(p.matchupId);
      }
    }
  }, [timer, assignment, send]);

  if (!assignment) {
    return (
      <div className="player-body center">
        <div className="badge warn">…</div>
      </div>
    );
  }

  // Seeded from the assignment, which is re-sent on reconnect, so this
  // survives a dropped connection without the room state having to say who has
  // answered — during quiplash that would say whose answer is the canned one.
  const allSent = assignment.prompts.every((p) => sent[p.matchupId]);

  if (allSent) {
    return (
      <Waiting title={t("sentWaiting")} hint={t("waitingOthersAnswer")} />
    );
  }

  return (
    <div className="player-body fade-in">
      <h1 className="answer-title">{t("writeFunny")}</h1>
      {assignment.prompts.map((p) => (
        <div key={p.matchupId} className="answer-block">
          <div className="answer-prompt" id={`prompt-${p.matchupId}`}>
            {p.prompt}
          </div>
          {sent[p.matchupId] ? (
            <div className="badge ok">{t("sent")}</div>
          ) : (
            <>
              <textarea
                className="input answer-input"
                aria-labelledby={`prompt-${p.matchupId}`}
                placeholder={t("yourAnswer")}
                maxLength={MAX_ANSWER_LEN}
                value={answers[p.matchupId] ?? ""}
                onChange={(e) => {
                  const value = e.target.value;
                  setAnswers((current) => ({ ...current, [p.matchupId]: value }));
                }}
              />
              <button
                className="btn primary"
                onClick={() => send(p.matchupId)}
                disabled={sending[p.matchupId] || !answers[p.matchupId]?.trim()}
              >
                {t("send")}
              </button>
            </>
          )}
        </div>
      ))}
      {error && <div className="badge error shake" role="alert">{error}</div>}
    </div>
  );
}

function VotingView({
  state,
  assignment,
  myPlayerId,
}: {
  state: RoomState;
  assignment: PlayerAssignment | null;
  myPlayerId: string;
}) {
  const { t } = useI18n();
  const matchup = state.quiplash?.activeMatchup ?? null;
  const [voted, setVoted] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The server already knows whether this vote landed. Without reading it, a
  // reconnect re-rendered the buttons and every tap came back "vote failed"
  // until the matchup moved on. Local state stays for instant feedback; this
  // is the recovery path. Players read it from their private assignment, since
  // publishing who has not voted would name the matchup's two authors while
  // their answers are still anonymous; audience members author nothing and
  // keep their public flag.
  const alreadyVoted =
    (matchup !== null && assignment?.votedMatchupId === matchup.id) ||
    (state.audience.find((a) => a.id === myPlayerId)?.hasVoted ?? false);

  useEffect(() => {
    setVoted(null);
    setChosen(null);
    setBusy(false);
    setError("");
  }, [matchup?.id]);

  if (!matchup) {
    return (
      <Waiting title={t("tallyingVotes")} />
    );
  }

  const isAuthor = assignment?.prompts.some(
    (prompt) => prompt.matchupId === matchup.id
  );

  if (isAuthor) {
    return (
      <Waiting title={t("yourMatchup")} hint={t("cantVoteOwn")} busy={false} />
    );
  }

  if (voted || alreadyVoted) {
    return (
      <Waiting title={t("voteSaved")} hint={t("waitingOthers")} />
    );
  }

  const vote = async (answerId: string) => {
    if (busy) return;
    // Mark the tapped answer immediately: waiting on the round trip before
    // showing anything made the tap feel like it had not registered.
    setChosen(answerId);
    setBusy(true);
    setError("");
    playSfx("vote");
    haptic();
    const res = await emitAck("vote:submit", {
      matchupId: matchup.id,
      answerId,
    });
    setBusy(false);
    if (res.ok) {
      setVoted(answerId);
    } else {
      setChosen(null);
      setError(t(errorKey(res.error ?? "vote_failed")));
    }
  };

  return (
    <div className="player-body fade-in">
      <h1 className="answer-prompt centered">{matchup.prompt}</h1>
      <p className="hint centered">{t("voteWhichFunnier")}</p>
      <div className="vote-options">
        {matchup.answers.map((a, i) => (
          <button
            key={a.answerId}
            className={`vote-btn c${i} ${
              chosen === a.answerId ? "chosen" : chosen ? "dimmed" : ""
            }`}
            onClick={() => vote(a.answerId)}
            disabled={busy}
            aria-label={t("ariaVote", { text: a.text })}
          >
            {a.text}
          </button>
        ))}
      </div>
      {error && <div className="badge error shake" role="alert">{error}</div>}
    </div>
  );
}

function TriviaAnswerView({
  state,
  submitted,
}: {
  state: RoomState;
  submitted?: boolean;
}) {
  const { t } = useI18n();
  const q = state.trivia?.question ?? null;
  const [picked, setPicked] = useState<number | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setPicked(null);
    setError("");
  }, [q?.id]);

  if (!q) {
    return (
      <div className="player-body center">
        <div className="badge warn">…</div>
      </div>
    );
  }

  if (submitted || picked !== null) {
    return (
      <Waiting title={t("triviaLocked")} hint={t("waitingOthers")} />
    );
  }

  const answer = async (optionIndex: number) => {
    setPicked(optionIndex);
    setError("");
    const res = await emitAck("trivia:answer", {
      questionId: q.id,
      optionIndex,
    });
    if (res.ok) playSfx("submit");
    else {
      setPicked(null);
      setError(t(errorKey(res.error ?? "submit_failed")));
    }
  };

  return (
    <div className="player-body fade-in">
      <h1 className="answer-prompt centered">{q.text}</h1>
      <div className="trivia-options player">
        {q.options.map((opt, i) => (
          <button
            key={i}
            className={`trivia-opt o${i}`}
            onClick={() => answer(i)}
          >
            <span className="opt-letter">{OPTION_LETTERS[i]}</span>{" "}
            <span className="opt-text">{opt}</span>
          </button>
        ))}
      </div>
      {error && <div className="badge error shake" role="alert">{error}</div>}
    </div>
  );
}

/** Bluff: write a lie good enough to fool the room. */
function BluffWriteView({
  state,
  assignment,
  submitted,
  timer,
}: {
  state: RoomState;
  assignment: PlayerAssignment | null;
  submitted?: boolean;
  timer: number | null;
}) {
  const { t } = useI18n();
  const q = state.bluff?.question ?? null;
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setText("");
    setSent(false);
    setError("");
  }, [q?.id]);

  // A ref, not `busy`: a tap can race the auto-submit within one render.
  const inFlight = useRef(false);
  const send = async () => {
    const lie = text.trim();
    if (!q || !lie || sent || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    const res = await emitAck("bluff:lie", { questionId: q.id, text: lie });
    inFlight.current = false;
    setBusy(false);
    if (res.ok) {
      playSfx("submit");
      haptic();
      setSent(true);
    } else {
      setError(t(errorKey(res.error)));
    }
  };
  const sendRef = useRef(send);
  sendRef.current = send;

  // As in Quiplash: a lie typed but not sent goes in before the clock runs out.
  useEffect(() => {
    if (timer !== null && timer <= 2) void sendRef.current();
  }, [timer]);

  if (!q) {
    return (
      <div className="player-body center">
        <div className="badge warn">…</div>
      </div>
    );
  }

  const serverSays =
    assignment?.bluff?.questionId === q.id && assignment.bluff.submitted;
  if (sent || submitted || serverSays) {
    return (
      <Waiting title={t("sentWaiting")} hint={t("waitingOthersAnswer")} />
    );
  }

  return (
    <form
      className="player-body fade-in"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <h1 className="answer-title">{t("bluffWriteTitle")}</h1>
      <div className="answer-prompt centered">{q.text}</div>
      <input
        className="input answer-input"
        placeholder={t("yourLie")}
        aria-label={t("yourLie")}
        maxLength={MAX_LIE_LEN}
        value={text}
        autoComplete="off"
        enterKeyHint="send"
        onChange={(event) => setText(event.target.value)}
      />
      <button type="submit" className="btn primary" disabled={busy || !text.trim()}>
        {t("send")}
      </button>
      {error && <div className="badge error shake" role="alert">{error}</div>}
    </form>
  );
}

/** Bluff: hunt for the real answer among everyone's lies. */
function BluffPickView({
  state,
  assignment,
  voted,
}: {
  state: RoomState;
  assignment: PlayerAssignment | null;
  voted?: boolean;
}) {
  const { t } = useI18n();
  const view = state.bluff;
  const q = view?.question ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setPicked(null);
    setError("");
  }, [q?.id]);

  if (!q || !view?.options) {
    return (
      <Waiting title={t("tallyingVotes")} />
    );
  }

  const mine = assignment?.bluff?.questionId === q.id ? assignment.bluff : null;
  if (picked || mine?.pickedOptionId || voted) {
    return (
      <Waiting title={t("bluffPicked")} hint={t("waitingOthers")} />
    );
  }

  const own = new Set(mine?.ownOptionIds ?? []);
  const pick = async (optionId: string) => {
    setPicked(optionId);
    setError("");
    playSfx("vote");
    haptic();
    const res = await emitAck("bluff:pick", { questionId: q.id, optionId });
    if (!res.ok) {
      setPicked(null);
      setError(t(errorKey(res.error)));
    }
  };

  return (
    <div className="player-body fade-in">
      <h1 className="answer-prompt centered">{q.text}</h1>
      <p className="hint centered">{t("bluffPickTitle")}</p>
      <div className="bluff-options player">
        {view.options.map((option, i) => {
          const isOwn = own.has(option.optionId);
          return (
            <button
              key={option.optionId}
              className={`bluff-option ${isOwn ? "own" : ""}`}
              onClick={() => void pick(option.optionId)}
              disabled={isOwn}
            >
              <span className="opt-letter">{OPTION_LETTERS[i]}</span>{" "}
              <span className="opt-text">{option.text}</span>
              {isOwn && <span className="bluff-credit">{t("bluffYourLie")}</span>}
            </button>
          );
        })}
      </div>
      {error && <div className="badge error shake" role="alert">{error}</div>}
    </div>
  );
}

/** Bluff: did you find the truth, and whose lie got you if not? */
function BluffPlayerResult({
  state,
  assignment,
  myPlayerId,
}: {
  state: RoomState;
  assignment: PlayerAssignment | null;
  myPlayerId: string;
}) {
  const { t } = useI18n();
  const view = state.bluff;
  const reveal = view?.reveal ?? null;
  const q = view?.question ?? null;
  const pickedId =
    assignment?.bluff && q && assignment.bluff.questionId === q.id
      ? assignment.bluff.pickedOptionId
      : null;
  const picked = reveal?.options.find((option) => option.optionId === pickedId) ?? null;
  const points =
    reveal?.pointsThisRound.find((entry) => entry.playerId === myPlayerId)?.points ?? 0;
  const foundTruth = picked?.isTruth ?? false;
  // The verdict needs the private assignment for this question. The server sends
  // none during the reveal stage, so a reload there keeps the neutral view until
  // the next question.
  const verdictReady = q !== null && assignment?.bluff?.questionId === q.id;
  const verdictKey = reveal && verdictReady ? (q?.id ?? "") : null;

  useEffect(() => {
    if (verdictKey !== null) playSfx(foundTruth ? "correct" : "wrong");
  }, [verdictKey, foundTruth]);

  if (!reveal || !verdictReady) {
    return (
      <LookAtTv />
    );
  }

  const truth = reveal.options.find((option) => option.isTruth);
  return (
    <div className={`player-body center fade-in result-${foundTruth ? "right" : "wrong"}`}>
      <div className="verdict-emoji slam-in">
        {foundTruth ? <VerdictRight /> : <VerdictWrong />}
      </div>
      <h1>{t(foundTruth ? "bluffFoundTruth" : picked ? "bluffFooled" : "timeUp")}</h1>
      {picked && !picked.isTruth && (
        <p className="hint">
          {picked.authors.length > 0
            ? t("bluffLieBy", { name: picked.authors.map((a) => a.name).join(", ") })
            : t("bluffHouseLie")}
        </p>
      )}
      {!foundTruth && truth && (
        <p className="hint">
          {t("bluffTruth")}: <b>{truth.text}</b>
        </p>
      )}
      {points > 0 && <p className="big-score">+<CountUp value={points} /></p>}
    </div>
  );
}

function TriviaPlayerResult({
  state,
  myPlayerId,
}: {
  state: RoomState;
  myPlayerId: string;
}) {
  const { t } = useI18n();
  const reveal = state.trivia?.reveal;
  const question = state.trivia?.question;
  // A correct trivia answer always scores > 0, a wrong/missed one scores 0.
  const mine = reveal?.pointsThisRound.find((p) => p.playerId === myPlayerId);
  const correct = (mine?.points ?? 0) > 0;
  // Every broadcast delivers a fresh `reveal` object — a reconnect or a late
  // audience join during results would replay the jingle — so key the sound on
  // which question was revealed instead.
  const revealedId = reveal ? (question?.id ?? "") : null;

  useEffect(() => {
    if (revealedId !== null) playSfx(correct ? "correct" : "wrong");
  }, [revealedId, correct]);

  if (!reveal) {
    return (
      <LookAtTv />
    );
  }

  return (
    <div className={`player-body center fade-in result-${correct ? "right" : "wrong"}`}>
      <div className="verdict-emoji slam-in">{correct ? <VerdictRight /> : <VerdictWrong />}</div>
      <h1>{correct ? t("triviaRight") : t("triviaWrong")}</h1>
      {correct ? (
        <p className="big-score">+<CountUp value={mine?.points ?? 0} /></p>
      ) : (
        question && (
          <p className="hint">
            {t("triviaCorrect")}: <b>{question.options[reveal.correctIndex]}</b>
          </p>
        )
      )}
    </div>
  );
}
