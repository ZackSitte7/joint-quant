(() => {
  const layer = document.getElementById("ink"),
    ctx = layer.getContext("2d");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  if (reduced.matches) return;
  const root = document.body;
  root.classList.add("intro", "etched");
  let start = performance.now(),
    raf,
    parts = [],
    logo,
    w,
    h,
    scale,
    mouse = null;
  const clamp = (x) => Math.max(0, Math.min(1, x));
  const smooth = (x) => x * x * (3 - 2 * x);
  function build() {
    w = innerWidth;
    h = innerHeight;
    scale = Math.max(1, Math.min(devicePixelRatio, 2));
    layer.width = w * scale;
    layer.height = h * scale;
    ctx.scale(scale, scale);
    parts = [];
    function dot(x, y, kind, delay, opacity) {
      const a = Math.random() * 6.28,
        r = (kind === 0 ? 95 : 34) * Math.random();
      parts.push({
        x,
        y,
        kind,
        delay: delay + Math.random() * 0.24,
        opacity,
        a,
        dx: r * Math.cos(a),
        dy: r * Math.sin(a),
      });
    }
    for (const el of document.querySelectorAll("strong,h2:not(#date)")) {
      const b = el.getBoundingClientRect();
      if (!b.width) continue;
      const main = el.tagName === "STRONG",
        s = getComputedStyle(el),
        m = document.createElement("canvas"),
        res = main ? 3 : 1.5;
      if (main) logo = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      m.width = (b.width + 14) * res;
      m.height = (b.height + 12) * res;
      const c = m.getContext("2d");
      c.scale(res, res);
      c.font = [s.fontStyle, s.fontWeight, s.fontSize, s.fontFamily].join(" ");
      c.letterSpacing = s.letterSpacing;
      c.textBaseline = "middle";
      c.fillText(el.textContent, 6, 6 + b.height / 2);
      const pixels = c.getImageData(0, 0, m.width, m.height).data;
      for (let i = 3; i < pixels.length; i += 4) {
        if (pixels[i] < 50 || Math.random() < 0.12) continue;
        let x = i >> 2;
        dot(
          b.x - 6 + (x % m.width) / res,
          b.y - 6 + Math.floor(x / m.width) / res,
          main ? 0 : 1,
          main ? 0 : 1.03,
          pixels[i] / 255,
        );
      }
    }
    function rule(x, y, dx, dy) {
      const n = Math.hypot(dx, dy);
      for (let i = 0; i < n; i += 0.85) {
        const f = i / n;
        dot(
          x + f * dx + Math.random() - 0.5,
          y + f * dy + Math.random() - 0.5,
          2,
          0.93 + f * 0.46,
          0.32 + Math.random() * 0.52,
        );
      }
    }
    for (const el of document.querySelectorAll(
      "section,.box+.box,.metrics>div:not(:first-child)",
    )) {
      const b = el.getBoundingClientRect();
      if (!b.width) continue;
      if (el.matches("section")) {
        rule(b.left, b.top, b.width, 0);
        rule(b.left, b.bottom, b.width, 0);
        rule(b.right, b.top, 0, b.height);
      }
      if (el.matches(".box") && w <= 970) rule(b.x, b.y, b.width, 0);
      else if (!el.closest(".metrics") || w > 970)
        rule(b.left, b.top, 0, b.height);
    }
    cancelAnimationFrame(raf);
    draw(performance.now());
  }
  function draw(now) {
    const t = (now - start) / 1000,
      k = smooth(clamp((t - 0.79) / 0.76)),
      zoom = 1 + (1 - k) * Math.min(3.6, w / 155);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = ctx.strokeStyle = "#f4f3ed";
    for (const p of parts) {
      let f = clamp((t - p.delay) / 0.54);
      if (!f) continue;
      const rem = (1 - f) ** 3;
      let x = p.x,
        y = p.y;
      if (!p.kind) {
        x = (x - logo.x) * zoom + logo.x * k + (w / 2) * (1 - k);
        y = (y - logo.y) * zoom + logo.y * k + (h / 2) * (1 - k);
      }
      let push = 0;
      if (mouse && t > 2) {
        const d = Math.hypot(x - mouse.x, y - mouse.y);
        push = clamp(1 - d / 56) ** 2 * clamp(1 - (now - mouse.time) / 700);
      }
      x += p.dx * (rem + push * 0.38);
      y += p.dy * (rem + push * 0.38);
      ctx.globalAlpha = p.opacity * f * (0.9 + 0.1 * Math.sin(t * 5 + p.a));
      if ((rem > 0.01 || push > 0.16) && p.a < 1.2) {
        ctx.beginPath();
        ctx.ellipse(x, y, 1 + rem * 5, 0.6 + rem * 3, p.a + t, 0, Math.PI * 2);
        ctx.lineWidth = 0.7;
        ctx.stroke();
      } else {
        const r = p.kind === 2 ? 0.93 : p.kind === 1 ? 1.12 : 0.66 * zoom;
        ctx.fillRect(x, y, r, r);
      }
    }
    if (t > 1.8) root.classList.remove("intro");
    if (t < 2.3 || (mouse && now - mouse.time < 750))
      raf = requestAnimationFrame(draw);
  }
  function skip() {
    start = 0 - performance.now() - 3000;
    root.classList.remove("intro");
    build();
  }
  addEventListener("pointermove", (e) => {
    if (performance.now() - start < 2100) return;
    mouse = { x: e.clientX, y: e.clientY, time: performance.now() };
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(draw);
  });
  addEventListener("click", skip);
  addEventListener("resize", skip);
  addEventListener("scroll", skip);
  build();
})();
