import { useEffect, useRef } from "react";

const COLORS = ["#f6bd45", "#ff7a5c", "#7cc4f0", "#ff9ccb", "#faf1dd"];
const FADE_FROM_MS = 2_800;
const LIFETIME_MS = 4_800;
const GRAVITY = 900;
/** Paper, not gravel: drag sets the slow, fluttering fall. */
const DRAG = 1.9;

interface Piece {
  x: number;
  y: number;
  vx: number;
  vy: number;
  width: number;
  height: number;
  color: string;
  angle: number;
  spin: number;
  flutter: number;
  flutterSpeed: number;
}

function launch(width: number, height: number, count: number): Piece[] {
  return Array.from({ length: count }, (_, i) => {
    const fromLeft = i % 2 === 0;
    // Two cannons in the lower corners, aimed at the middle of the screen.
    const angle = (fromLeft ? -62 : -118) * (Math.PI / 180) + (Math.random() - 0.5) * 0.7;
    const speed = height * (1.5 + Math.random() * 1.5);
    const size = 7 + Math.random() * 7;
    return {
      x: fromLeft ? -10 : width + 10,
      y: height * 0.92,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      width: size,
      height: size * (0.45 + Math.random() * 0.4),
      color: COLORS[i % COLORS.length],
      angle: Math.random() * Math.PI,
      spin: (Math.random() - 0.5) * 7,
      flutter: Math.random() * Math.PI * 2,
      flutterSpeed: 5 + Math.random() * 6,
    };
  });
}

/** Two bursts of paper from the corners, `delay` seconds after mounting. */
export function Confetti({ delay = 0 }: { delay?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  // Only the first value matters: a later re-render must not fire it again.
  const initialDelay = useRef(delay);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return undefined;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return undefined;

    let frame = 0;
    const fire = () => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      const pieces = launch(width, height, width < 600 ? 80 : 150);
      const start = performance.now();
      let last = start;

      const tick = (now: number) => {
        // Seconds, not frames, so a 144 Hz screen does not run it at double speed.
        const dt = Math.min(0.05, (now - last) / 1_000);
        last = now;
        const age = now - start;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);
        if (age >= LIFETIME_MS) return;
        ctx.globalAlpha =
          age < FADE_FROM_MS ? 1 : 1 - (age - FADE_FROM_MS) / (LIFETIME_MS - FADE_FROM_MS);
        for (const p of pieces) {
          const drag = Math.exp(-DRAG * dt);
          p.vx *= drag;
          p.vy = p.vy * drag + GRAVITY * dt;
          p.flutter += p.flutterSpeed * dt;
          p.x += (p.vx + Math.sin(p.flutter) * 45) * dt;
          p.y += p.vy * dt;
          p.angle += p.spin * dt;
          if (p.y > height + 20) continue;
          const cos = Math.cos(p.angle);
          const sin = Math.sin(p.angle);
          // Squashing the height is the paper turning edge-on.
          const turn = Math.cos(p.flutter);
          ctx.setTransform(dpr * cos, dpr * sin, -dpr * sin * turn, dpr * cos * turn, p.x * dpr, p.y * dpr);
          ctx.fillStyle = p.color;
          ctx.fillRect(-p.width / 2, -p.height / 2, p.width, p.height);
        }
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };

    const timer = window.setTimeout(fire, initialDelay.current * 1_000);
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, []);

  return <canvas ref={ref} className="confetti-canvas" aria-hidden />;
}
