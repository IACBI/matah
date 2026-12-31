import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { RoomState } from "../../../shared/src/index";
import { useI18n } from "../i18n";
import { Avatar } from "./Avatar";
import { IconTimer } from "./icons";

const DANGER_SECONDS = 5;

/** Whether someone still has something to do before the clock runs out. */
export function isDeciding(state: RoomState): boolean {
  return (
    state.phase === "answering" ||
    (state.phase === "voting" && !state.quiplash?.matchupReveal)
  );
}

function timerView(state: RoomState, secondsLeft: number) {
  const paused = state.pausedRemainingMs !== null;
  const total = state.phaseTotalMs === null ? 0 : state.phaseTotalMs / 1_000;
  return {
    // After a restart the clock gets extra time, so the share left can exceed one.
    share: total > 0 ? Math.min(1, secondsLeft / total) : 1,
    tone: paused
      ? "paused"
      : secondsLeft <= DANGER_SECONDS && isDeciding(state)
        ? "danger"
        : "",
  };
}

/** The TV clock: a number inside a ring that drains with the phase. */
export function TimerRing({ state, secondsLeft }: { state: RoomState; secondsLeft: number }) {
  const { t } = useI18n();
  const { share, tone } = timerView(state, secondsLeft);
  return (
    <div
      className={`timer ${tone}`}
      role="timer"
      aria-label={t("secondsLeft", { n: secondsLeft })}
    >
      <svg viewBox="0 0 44 44" aria-hidden="true">
        <circle className="timer-track" cx="22" cy="22" r="19" />
        <circle
          className="timer-left"
          cx="22"
          cy="22"
          r="19"
          pathLength="1"
          style={{ strokeDashoffset: share - 1 }}
        />
      </svg>
      {/* Keyed so the last seconds each get their own beat. */}
      <span key={tone === "danger" ? secondsLeft : "calm"}>{secondsLeft}</span>
    </div>
  );
}

/** The phone clock: a number, and a bar across the header that drains. */
export function TimerBar({ state, secondsLeft }: { state: RoomState; secondsLeft: number }) {
  const { t } = useI18n();
  const { share, tone } = timerView(state, secondsLeft);
  return (
    <>
      <span
        className={`player-timer ${tone}`}
        role="timer"
        aria-label={t("secondsLeft", { n: secondsLeft })}
      >
        <IconTimer /> {secondsLeft}
      </span>
      <span className={`player-timebar ${tone}`} aria-hidden="true">
        <span style={{ transform: `scaleX(${share})` }} />
      </span>
    </>
  );
}

/** The house's highest honour: every vote in the room went to one answer. */
export function MatahStamp({ delay = 0 }: { delay?: number }) {
  return (
    <span className="matah-stamp" style={{ animationDelay: `${delay}s` }}>
      Matah!
    </span>
  );
}

const COUNT_UP_MS = 700;

function motionAllowed(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** A number that runs up to its value, starting `delay` seconds after it appears. */
export function CountUp({ value, delay = 0 }: { value: number; delay?: number }) {
  const [shown, setShown] = useState(() => (motionAllowed() ? 0 : value));
  // The delay belongs to the entrance; if it changes later the number must not rerun.
  const initialDelay = useRef(delay);
  useEffect(() => {
    if (!motionAllowed()) {
      setShown(value);
      return undefined;
    }
    let frame = 0;
    let startAt = 0;
    const step = () => {
      const progress = Math.min(1, Math.max(0, (performance.now() - startAt) / COUNT_UP_MS));
      setShown(Math.round(value * (1 - (1 - progress) ** 3)));
      if (progress < 1) frame = requestAnimationFrame(step);
    };
    const timer = window.setTimeout(() => {
      startAt = performance.now();
      frame = requestAnimationFrame(step);
    }, initialDelay.current * 1_000);
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [value]);
  return <>{shown}</>;
}

/** The player holding this phone, so their waiting screens can show their face. */
export const MyAvatar = createContext("");

/** What a phone shows while the room is busy elsewhere. */
export function Waiting({
  title,
  hint,
  busy = true,
  children,
}: {
  title: string;
  hint?: string;
  /** Show the dots: something is still going to happen here on its own. */
  busy?: boolean;
  children?: ReactNode;
}) {
  const avatar = useContext(MyAvatar);
  return (
    <div className="player-body center fade-in">
      <Avatar id={avatar} className="waiting-avatar" />
      <h1>{title}</h1>
      {hint && <p className="hint">{hint}</p>}
      {busy && (
        <span className="waiting-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
      {children}
    </div>
  );
}
