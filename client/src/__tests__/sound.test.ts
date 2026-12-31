import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Sound = typeof import('../sound');

/** Records what is scheduled and rejects the values a real browser would. */
class FakeParam {
  value = 0;
  calls: [string, number, number][] = [];
  private note(kind: string, value: number, at: number) {
    if (!Number.isFinite(value) || !Number.isFinite(at) || at < 0) {
      throw new RangeError(`${kind}(${value}, ${at})`);
    }
    this.calls.push([kind, value, at]);
  }
  setValueAtTime(value: number, at: number) { this.note('set', value, at); }
  linearRampToValueAtTime(value: number, at: number) { this.note('linear', value, at); }
  exponentialRampToValueAtTime(value: number, at: number) {
    if (value === 0) throw new RangeError('exponential ramp to zero');
    this.note('exponential', value, at);
  }
  setTargetAtTime(value: number, at: number) { this.note('target', value, at); }
  cancelScheduledValues() {}
}

class FakeNode {
  gain = new FakeParam();
  frequency = new FakeParam();
  detune = new FakeParam();
  Q = new FakeParam();
  threshold = new FakeParam();
  ratio = new FakeParam();
  buffer: unknown = null;
  type = '';
  disconnected = false;
  startedAt: number | null = null;
  connect<T>(next: T): T { return next; }
  disconnect() { this.disconnected = true; }
  start(at: number) { this.startedAt = at; }
  stop() {}
}

let contexts: FakeContext[] = [];

class FakeContext {
  currentTime = 10;
  sampleRate = 100;
  state = 'running';
  destination = new FakeNode();
  sources: FakeNode[] = [];
  gains: FakeNode[] = [];
  resume = vi.fn();
  constructor() { contexts.push(this); }
  private source() { const node = new FakeNode(); this.sources.push(node); return node; }
  createGain() { const node = new FakeNode(); this.gains.push(node); return node; }
  createOscillator() { return this.source(); }
  createBufferSource() { return this.source(); }
  createBiquadFilter() { return new FakeNode(); }
  createDynamicsCompressor() { return new FakeNode(); }
  createConvolver() { return new FakeNode(); }
  createBuffer(_channels: number, length: number) {
    return { getChannelData: () => new Float32Array(length) };
  }
}

const NAMES = [
  'click', 'join', 'start', 'submit', 'card', 'vote', 'ballot', 'matchup', 'reveal',
  'roll', 'stamp', 'row', 'correct', 'wrong', 'win', 'tick', 'react',
] as const;

let sound: Sound;
const master = () => contexts[0].gains[0];

beforeEach(async () => {
  contexts = [];
  vi.stubGlobal('AudioContext', FakeContext);
  vi.resetModules(); // the module keeps one context for the page's lifetime
  sound = await import('../sound');
  vi.useFakeTimers(); // after the import, which needs real ones
});

afterEach(() => {
  sound.setMusic(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('playSfx', () => {
  it.each(NAMES)('plays "%s" right away', (name) => {
    sound.playSfx(name);
    const starts = contexts[0].sources.map((source) => source.startedAt ?? 0);
    expect(starts.length).toBeGreaterThan(0);
    expect(Math.min(...starts)).toBeCloseTo(10);
  });

  it('holds a delayed sound back until its moment', () => {
    sound.playSfx('stamp', 2);
    vi.advanceTimersByTime(1_900);
    expect(contexts).toHaveLength(0);
    vi.advanceTimersByTime(100);
    expect(contexts[0].sources.length).toBeGreaterThan(0);
  });

  it('drops delayed sounds whose moment never comes', () => {
    sound.playSfx('win', 3);
    sound.cancelPendingSfx();
    vi.advanceTimersByTime(5_000);
    expect(contexts).toHaveLength(0);
  });

  it('shares one audio context between sounds', () => {
    sound.playSfx('click');
    sound.playSfx('vote');
    expect(contexts).toHaveLength(1);
  });

  it('waits for the first tap instead of queueing sounds up behind it', () => {
    vi.stubGlobal('navigator', { userActivation: { hasBeenActive: false } });
    sound.playSfx('join');
    expect(contexts).toHaveLength(0);
  });

  it('wakes a context the browser has suspended', () => {
    sound.playSfx('click');
    contexts[0].state = 'suspended';
    sound.playSfx('click');
    expect(contexts[0].resume).toHaveBeenCalled();
  });

  it('is silent where Web Audio is missing', () => {
    vi.stubGlobal('AudioContext', undefined);
    expect(() => sound.playSfx('win')).not.toThrow();
  });
});

describe('the mute switch', () => {
  it('silences what is already ringing and starts nothing new', () => {
    sound.playSfx('win');
    const before = contexts[0].sources.length;
    sound.setMuted(true);
    sound.playSfx('click');
    expect(contexts[0].sources).toHaveLength(before);
    expect(master().gain.calls.at(-1)?.[1]).toBe(0);
  });

  it('is remembered across visits', async () => {
    sound.setMuted(true);
    vi.useRealTimers();
    vi.resetModules();
    const reloaded: Sound = await import('../sound');
    expect(reloaded.isMuted()).toBe(true);
    reloaded.setMuted(false);
    expect(localStorage.getItem('matah.muted')).toBe('0');
  });

  it('covers the buzz too', () => {
    const vibrate = vi.fn();
    vi.stubGlobal('navigator', { vibrate });
    sound.haptic(12);
    expect(vibrate).toHaveBeenCalledWith(12);
    sound.setMuted(true);
    sound.haptic(12);
    expect(vibrate).toHaveBeenCalledTimes(1);
  });
});

describe('setMusic', () => {
  it('keeps scheduling ahead of the clock, and only one loop at a time', () => {
    sound.setMusic(true);
    sound.setMusic(true);
    const [ctx] = contexts;
    const first = ctx.sources.length;
    expect(first).toBeGreaterThan(0);
    vi.advanceTimersByTime(250);
    expect(ctx.sources, 'the lookahead is still full').toHaveLength(first);
    ctx.currentTime += 5;
    vi.advanceTimersByTime(250);
    expect(ctx.sources.length).toBeGreaterThan(first);
  });

  it('does no audio work while muted, and picks up on unmute', () => {
    sound.setMuted(true);
    sound.setMusic(true);
    vi.advanceTimersByTime(1_000);
    expect(contexts).toHaveLength(0);
    sound.setMuted(false);
    vi.advanceTimersByTime(250);
    expect(contexts[0].sources.length).toBeGreaterThan(0);
  });

  it('fades out and lets go when it stops', () => {
    sound.setMusic(true);
    const [ctx] = contexts;
    const bus = ctx.gains.find((node) => node.gain.calls.some(([, value]) => value === 0.42));
    sound.setMusic(false);
    expect(bus?.gain.calls.at(-1)?.slice(0, 2)).toEqual(['target', 0]);
    const stopped = ctx.sources.length;
    ctx.currentTime += 5;
    vi.advanceTimersByTime(2_000);
    expect(ctx.sources).toHaveLength(stopped);
    expect(bus?.disconnected).toBe(true);
  });
});
