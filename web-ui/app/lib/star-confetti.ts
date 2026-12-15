// lib/star-confetti.ts — 按需加载的零依赖 Canvas 礼花粒子动效
// 仅在一键点亮 GitHub Star 成功时动态加载并激发一簇，遵循系统 prefers-reduced-motion，
// 粒子落尽后立即卸载临时画布，主包零体积负担、常驻零重绘。

const CONFETTI_PALETTE = [
  "#f59e0b",
  "#10b981",
  "#3b82f6",
  "#ec4899",
  "#8b5cf6",
  "#f97316",
  "#14b8a6",
] as const;

interface ConfettiParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  aspect: number;
  color: string;
  rotation: number;
  rotationSpeed: number;
  tiltAngle: number;
  tiltSpeed: number;
  tick: number;
  totalTicks: number;
}

export function celebrateStarConfetti(originSelector = "[data-github-star-toast]"): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 0 || vh <= 0) return;

  let originX = vw * 0.85;
  let originY = vh * 0.88;
  const anchor = document.querySelector(originSelector);
  if (anchor instanceof HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      originX = rect.left + rect.width * 0.5;
      originY = rect.top + rect.height * 0.35;
    }
  }

  const canvas = document.createElement("canvas");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(vw * dpr);
  canvas.height = Math.floor(vh * dpr);
  canvas.setAttribute("aria-hidden", "true");
  Object.assign(canvas.style, {
    position: "fixed",
    inset: "0",
    width: `${vw}px`,
    height: `${vh}px`,
    pointerEvents: "none",
    zIndex: "1000000000",
  });

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  document.body.appendChild(canvas);

  const particleCount = 150;
  const decay = 0.91;
  const gravity = 1.45;
  const particles: ConfettiParticle[] = [];

  for (let i = 0; i < particleCount; i++) {
    const angle = Math.random() * Math.PI * 2;
    const speed = 10 + Math.random() * 26;
    particles.push({
      x: originX,
      y: originY,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 4,
      size: 5 + Math.random() * 4.5,
      aspect: 0.55 + Math.random() * 0.85,
      color: CONFETTI_PALETTE[i % CONFETTI_PALETTE.length]!,
      rotation: Math.random() * Math.PI * 2,
      rotationSpeed: (Math.random() - 0.5) * 0.24,
      tiltAngle: Math.random() * Math.PI * 2,
      tiltSpeed: 0.12 + Math.random() * 0.18,
      tick: 0,
      totalTicks: 115 + Math.floor(Math.random() * 35),
    });
  }

  let rafId = 0;
  const cleanup = () => {
    if (rafId) cancelAnimationFrame(rafId);
    canvas.remove();
  };

  const frame = () => {
    ctx.clearRect(0, 0, vw, vh);
    let alive = 0;

    for (const p of particles) {
      if (p.tick >= p.totalTicks) continue;
      p.tick += 1;
      p.x += p.vx;
      p.y += p.vy;
      p.vx *= decay;
      p.vy = p.vy * decay + gravity;
      p.rotation += p.rotationSpeed;
      p.tiltAngle += p.tiltSpeed;

      if (p.y > vh + 40) continue;
      alive += 1;

      const progress = p.tick / p.totalTicks;
      const alpha = progress < 0.65 ? 1 : Math.max(0, 1 - (progress - 0.65) / 0.35);
      const scaleY = Math.cos(p.tiltAngle);

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rotation);
      ctx.scale(1, scaleY);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -(p.size * p.aspect) / 2, p.size, p.size * p.aspect);
      ctx.restore();
    }

    if (alive > 0) {
      rafId = requestAnimationFrame(frame);
    } else {
      cleanup();
    }
  };

  rafId = requestAnimationFrame(frame);
}
