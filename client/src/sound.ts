// Every sound is synthesized with the Web Audio API; there are no audio files.
//
// All voices share one key (D major pentatonic) and one output chain: a little
// room reverb, then a compressor. That is what lets a burst of votes, a drum roll
// and the music overlap on a TV speaker without clashing or clipping.

type SfxName =
  | "click"
  | "join"
  | "start"
  | "submit"
  | "card"
  | "vote"
  | "ballot"
  | "matchup"
  | "reveal"
  | "roll"
  | "stamp"
  | "row"
  | "correct"
  | "wrong"
  | "win"
  | "tick"
  | "react";

const MUTE_KEY = "matah.muted";
const MASTER_LEVEL = 0.9;

interface Rig {
  ctx: AudioContext;
  master: GainNode;
  /** Dry input: goes straight to the output chain. */
  dry: AudioNode;
  /** The same, plus a send into the reverb. */
  wet: AudioNode;
  noise: AudioBuffer;
}

let rig: Rig | null = null;
let muted = readMutedPref();

function readMutedPref(): boolean {
  try {
    return localStorage.getItem(MUTE_KEY) === "1";
  } catch {
    return false;
  }
}

/** A short decaying noise burst: the sound of a living room, not a cathedral. */
function roomImpulse(ctx: AudioContext): AudioBuffer {
  const length = Math.floor(ctx.sampleRate * 0.9);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 3.2;
    }
  }
  return buffer;
}

function whiteNoise(ctx: AudioContext): AudioBuffer {
  const buffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
  return buffer;
}

function buildRig(ctx: AudioContext): Rig {
  const master = ctx.createGain();
  master.gain.value = muted ? 0 : MASTER_LEVEL;
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -16;
  compressor.ratio.value = 4;
  master.connect(compressor).connect(ctx.destination);

  const wet = ctx.createGain();
  wet.connect(master);
  const send = ctx.createGain();
  send.gain.value = 0.2;
  const reverb = ctx.createConvolver();
  reverb.buffer = roomImpulse(ctx);
  wet.connect(send).connect(reverb).connect(master);

  return { ctx, master, dry: master, wet, noise: whiteNoise(ctx) };
}

function audio(): Rig | null {
  if (typeof window === "undefined") return null;
  // Before the first tap the context stays suspended with its clock at zero, so
  // every sound asked for until then would play at once on that tap.
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return null;
  if (!rig) {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    if (!Ctor) return null;
    rig = buildRig(new Ctor());
  }
  // Browsers suspend audio until a user gesture; resume opportunistically.
  if (rig.ctx.state === "suspended") void rig.ctx.resume();
  return rig;
}

/* ---------------- Voices ---------------- */

/** MIDI note number to frequency. */
const hz = (note: number) => 440 * 2 ** ((note - 69) / 12);

function envelope(r: Rig, at: number, peak: number, attack: number, decay: number): GainNode {
  const gain = r.ctx.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.linearRampToValueAtTime(peak, at + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + attack + decay);
  return gain;
}

/** A wooden bar: a sine with a quick bright overtone on the strike. */
function marimba(r: Rig, note: number, at: number, level = 0.2, out: AudioNode = r.wet): void {
  for (const [ratio, share, decay] of [[1, 1, 0.42], [3.93, 0.28, 0.07]]) {
    const osc = r.ctx.createOscillator();
    osc.frequency.value = hz(note) * ratio;
    osc.connect(envelope(r, at, level * share, 0.004, decay)).connect(out);
    osc.start(at);
    osc.stop(at + decay + 0.05);
  }
}

/** Soft brass: detuned saws behind a filter that opens and closes. */
function brass(r: Rig, note: number, at: number, length: number, level = 0.07): void {
  const filter = r.ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(400, at);
  filter.frequency.linearRampToValueAtTime(2_200, at + 0.07);
  filter.frequency.exponentialRampToValueAtTime(500, at + length);
  filter.connect(envelope(r, at, level, 0.03, length)).connect(r.wet);
  for (const cents of [-7, 7]) {
    const osc = r.ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.value = hz(note);
    osc.detune.value = cents;
    osc.connect(filter);
    osc.start(at);
    osc.stop(at + length + 0.1);
  }
}

/** A tone that falls in pitch: drums, thuds and pops. */
function drop(r: Rig, from: number, to: number, at: number, length: number, level: number): void {
  const osc = r.ctx.createOscillator();
  osc.frequency.setValueAtTime(from, at);
  osc.frequency.exponentialRampToValueAtTime(to, at + length);
  osc.connect(envelope(r, at, level, 0.003, length)).connect(r.dry);
  osc.start(at);
  osc.stop(at + length + 0.05);
}

/** Filtered noise: paper, brushes and air. */
function hiss(
  r: Rig,
  at: number,
  length: number,
  level: number,
  frequency: number,
  out: AudioNode = r.wet,
): void {
  const source = r.ctx.createBufferSource();
  source.buffer = r.noise;
  const filter = r.ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = frequency;
  filter.Q.value = 0.9;
  source.connect(filter).connect(envelope(r, at, level, 0.004, length)).connect(out);
  // A random offset, or a run of identical bursts sounds like a machine.
  source.start(at, Math.random() * 0.5, length + 0.05);
}

/* ---------------- Effects ---------------- */

// D major pentatonic from D4.
const D4 = 62;
const FS4 = 66;
const A4 = 69;
const B4 = 71;
const D5 = 74;
const FS5 = 78;
const A5 = 81;

const recipes: Record<SfxName, (r: Rig, at: number) => void> = {
  click: (r, at) => marimba(r, A4, at, 0.09),
  join: (r, at) => {
    drop(r, 300, 620, at, 0.07, 0.12);
    marimba(r, D5, at + 0.05, 0.18);
    marimba(r, A5, at + 0.13, 0.16);
  },
  start: (r, at) => {
    [D4, A4, D5].forEach((note, i) => brass(r, note, at + i * 0.09, 0.5));
    drop(r, 150, 48, at + 0.18, 0.3, 0.4);
  },
  submit: (r, at) => {
    hiss(r, at, 0.09, 0.14, 2_600);
    marimba(r, FS4, at + 0.05, 0.16);
    marimba(r, B4, at + 0.12, 0.18);
  },
  card: (r, at) => {
    hiss(r, at, 0.06, 0.2, 3_200);
    drop(r, 210, 110, at + 0.03, 0.07, 0.16);
  },
  vote: (r, at) => {
    drop(r, 240, 130, at, 0.08, 0.2);
    marimba(r, A4, at + 0.02, 0.16);
  },
  ballot: (r, at) => marimba(r, D5, at, 0.08),
  matchup: (r, at) => {
    hiss(r, at, 0.16, 0.12, 1_400);
    drop(r, 170, 60, at + 0.2, 0.22, 0.35);
    brass(r, D4, at + 0.2, 0.4, 0.05);
    brass(r, A4, at + 0.2, 0.4, 0.05);
  },
  reveal: (r, at) => {
    marimba(r, A4, at, 0.16);
    marimba(r, D5, at + 0.09, 0.18);
  },
  roll: (r, at) => {
    // A brush roll that swells into whatever lands next.
    for (let i = 0; i < 16; i += 1) hiss(r, at + i * 0.055, 0.05, 0.08 + i * 0.02, 1_000);
  },
  stamp: (r, at) => {
    drop(r, 190, 42, at, 0.26, 0.6);
    hiss(r, at, 0.07, 0.35, 900);
    [D4, FS4, A4, D5].forEach((note) => brass(r, note, at + 0.1, 0.8, 0.055));
  },
  row: (r, at) => {
    hiss(r, at, 0.05, 0.1, 2_400);
    marimba(r, D4, at, 0.14);
  },
  correct: (r, at) => {
    [D5, FS5, A5].forEach((note, i) => marimba(r, note, at + i * 0.09, 0.2));
  },
  wrong: (r, at) => {
    // A shrug rather than a buzzer: it plays on every phone that missed.
    marimba(r, 57, at, 0.2);
    marimba(r, 54, at + 0.16, 0.2);
  },
  win: (r, at) => {
    [D4, FS4, A4].forEach((note, i) => brass(r, note, at + i * 0.13, 0.22, 0.08));
    [D4, A4, D5, FS5].forEach((note) => brass(r, note, at + 0.42, 1.3, 0.06));
    [D5, FS5, A5, 86].forEach((note, i) => marimba(r, note, at + 0.5 + i * 0.08, 0.13));
    drop(r, 160, 45, at + 0.42, 0.4, 0.45);
  },
  tick: (r, at) => marimba(r, 86, at, 0.11, r.dry),
  react: (r, at) => drop(r, 380, 760, at, 0.06, 0.07),
};

const pending = new Set<number>();

/** Play an effect now, or `delay` seconds from now to land on an animation. */
export function playSfx(name: SfxName, delay = 0): void {
  if (delay > 0) {
    // A timer rather than a scheduled note, so a skipped animation can take its
    // sounds with it.
    const timer = window.setTimeout(() => {
      pending.delete(timer);
      playSfx(name);
    }, delay * 1_000);
    pending.add(timer);
    return;
  }
  if (muted) return;
  try {
    const r = audio();
    if (r) recipes[name](r, r.ctx.currentTime);
  } catch {
    /* ignore audio errors */
  }
}

/** Drop the delayed effects that have not sounded yet. */
export function cancelPendingSfx(): void {
  for (const timer of pending) window.clearTimeout(timer);
  pending.clear();
}

/* ---------------- Music while the room is writing ---------------- */

const STEP_SECONDS = 60 / 96 / 2; // eighth notes at 96 bpm
const LOOP_STEPS = 32;
/** Scheduled this far ahead, because a hidden tab only runs timers once a second. */
const LOOKAHEAD_SECONDS = 1.3;
const BASS: Record<number, number> = { 0: 38, 6: 45, 8: 43, 14: 38, 16: 40, 22: 47, 24: 45, 30: 45 };
const MELODY: Record<number, number> = {
  3: A4, 5: B4, 10: D5, 13: A4, 19: FS4, 21: A4, 26: B4, 27: A4, 29: FS4,
};

let stopMusic: (() => void) | null = null;

/** A quiet loop on the host screen. It runs under talking, so it stays sparse. */
export function setMusic(playing: boolean): void {
  if (!playing) {
    stopMusic?.();
    stopMusic = null;
    return;
  }
  if (stopMusic) return;

  let bus: GainNode | null = null;
  let step = 0;
  let nextAt = 0;
  const schedule = () => {
    if (muted) return;
    try {
      const r = audio();
      if (!r || r.ctx.state !== "running") return;
      const now = r.ctx.currentTime;
      if (!bus) {
        bus = r.ctx.createGain();
        bus.gain.setValueAtTime(0, now);
        bus.gain.linearRampToValueAtTime(0.42, now + 1.5);
        bus.connect(r.wet);
      }
      if (nextAt < now) nextAt = now + 0.08;
      while (nextAt < now + LOOKAHEAD_SECONDS) {
        const bass = BASS[step];
        const melody = MELODY[step];
        if (bass) marimba(r, bass, nextAt, 0.34, bus);
        // Dropping a note now and then keeps a minute of the same loop bearable.
        if (melody && Math.random() > 0.25) marimba(r, melody, nextAt, 0.13, bus);
        if (step % 4 === 2) hiss(r, nextAt, 0.035, 0.07, 6_000, bus);
        step = (step + 1) % LOOP_STEPS;
        nextAt += STEP_SECONDS;
      }
    } catch {
      /* ignore audio errors */
    }
  };
  schedule();
  const timer = window.setInterval(schedule, 250);
  stopMusic = () => {
    window.clearInterval(timer);
    if (!bus || !rig) return;
    const now = rig.ctx.currentTime;
    bus.gain.cancelScheduledValues(now);
    bus.gain.setTargetAtTime(0, now, 0.12);
    const finished = bus;
    window.setTimeout(() => finished.disconnect(), 1_500);
  };
}

/* ---------------- Haptics and the mute switch ---------------- */

/**
 * A short buzz to confirm a tap on the phone screen.
 *
 * Rides the same mute switch as sound: someone who silenced the game does not
 * want their pocket buzzing either. No-op where the API is unsupported.
 */
export function haptic(durationMs = 10): void {
  if (muted || typeof navigator === "undefined" || !navigator.vibrate) return;
  try {
    navigator.vibrate(durationMs);
  } catch {
    /* vibration can be blocked by permissions policy */
  }
}

export function setMuted(value: boolean): void {
  muted = value;
  if (rig) rig.master.gain.setTargetAtTime(value ? 0 : MASTER_LEVEL, rig.ctx.currentTime, 0.02);
  try {
    localStorage.setItem(MUTE_KEY, value ? "1" : "0");
  } catch {
    /* storage unavailable (private mode) — keep the in-memory preference */
  }
}

export function isMuted(): boolean {
  return muted;
}
