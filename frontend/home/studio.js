const stage = $("stage"),
  cover = $("wave"),
  pen = cover.getContext("2d"),
  reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
let progress = 0,
  pending = null,
  muted = false;
const sounds = ["select", "tap_01", "tap_02", "tap_03", "tap_04", "tap_05"].map(
  (id) => new Audio("https://www.baseline.agency/music/" + id + ".mp3"),
);
function play(index) {
  if (muted) return;
  const a = sounds[index];
  a.volume = 0.225;
  a.currentTime = 0;
  a.play().catch(() => {});
}
document.addEventListener("pointerover", (e) => {
  if (e.target.closest(".levels")) return;
  const target = e.target.closest("button,tbody tr");
  if (target && !target.contains(e.relatedTarget))
    play(1 + Math.floor(Math.random() * 5));
});
document.addEventListener("click", (e) => {
  if (
    !e.target.closest("[data-side],[data-ref]") &&
    e.target.closest("button,tbody tr,select")
  )
    play(0);
});
$("sound").onclick = () => {
  muted = !muted;
  $("sound").textContent = muted ? "×" : "ıⅠıⅡı";
  $("sound").title = muted ? "开启声音" : "静音";
  $("sound").setAttribute("aria-label", $("sound").title);
  if (muted) sounds.forEach((a) => a.pause());
};
function go(n) {
  glideTo(n * innerHeight, 460);
}
function enter() {
  pending = null;
  go(1);
}
function listView() {
  $("back").click();
  enter();
}
function first() {
  if (!contracts?.length) calendar();
  if(!contracts?.length){enter();return;}
  pending = () => {
    openChart(0);
    if(!current.series&&!current.future)switchMode("v");
  };
  go(1);
  layout();
}
$("days").addEventListener("click", () => {
  if (!$("detail").hidden) $("back").click();
});
const clamp = (x) => Math.min(1, Math.max(0, x));
// The horizontal rule leads the gesture. Both axes are reversible and
// share the same endpoints, without timers that outlive a direction change.
function phase(p, start, end) {
  const u = clamp((p - start) / (end - start));
  return u * u * (3 - 2 * u);
}
function ruleProgress(p) {
  return reduce ? {x:p, y:p} : {x:phase(p,.14,1), y:phase(p,0,.78)};
}
let velocity = 0;
let visualY = scrollY,
  targetY = scrollY,
  lastTime = 0,
  frame = 0,
  previousRaw = -1;
function layout(force = false) {
  const raw = clamp(visualY / innerHeight),
    t = raw * raw * (3 - 2 * raw),
    small = innerWidth <= 800;
  const deskProgress = prepared ? clamp(visualY / innerHeight - 1) : 0;
  if (prepared) expandDesk(deskProgress, force);
  if (!force && raw === previousRaw && !pending) return;
  previousRaw = raw;
  progress = t;
  const axes = ruleProgress(raw);
  const x = 55 - (small ? 5 : 24) * axes.x,
    y = 51 - 30 * axes.y;
  if (!deskProgress) {
    stage.style.setProperty("--x", x + "%");
    stage.style.setProperty("--y", y + "%");
  }
  stage.classList.toggle("compact", small && t > 0.5);
  const lift = Math.min(innerHeight * 0.255, innerWidth * 0.135 + 65);
  stage.style.setProperty("--lift", -lift * (1 - t) + "px");
  const bg = Math.round(215 - 194 * t),
    fg = t > 0.48 ? "#eee" : "#282828";
  document.body.style.background = "rgb(" + [bg, bg, bg] + ")";
  document.body.style.color = fg;
  stage.style.setProperty("--fg", fg);
  stage.style.setProperty("--bg", t > 0.48 ? "#151515" : "#ddd");
  for (const el of stage.querySelectorAll(".fade,.focus")) {
    const focus = el.classList.contains("focus"),
      a = focus ? clamp((t - 0.51) * 2.1) : clamp(1 - t * 2.2);
    el.style.opacity = a;
    el.style.visibility = a ? "visible" : "hidden";
    el.style.transform = "translateY(" + (1 - a) * (focus ? 35 : -28) + "px)";
  }
  if (t > 0.998 && pending) {
    const fn = pending;
    pending = null;
    fn();
  }
  if (!$("detail").hidden && t > 0.5) draw();
}

let settleTimer, glideFrame = 0, dragging = false;
function interruptSnap() {
  clearTimeout(settleTimer);
  cancelAnimationFrame(glideFrame);
  glideFrame = 0;
  stage.classList.remove("opening");
}
function glideTo(edge, duration) {
  interruptSnap();
  const from = scrollY, start = performance.now();
  const distance = edge - from;
  function step(now) {
    const t = reduce ? 1 : clamp((now - start) / duration);
    const eased = t * t * (3 - 2 * t);
    scrollTo({top: from + distance * eased, behavior: "instant"});
    glideFrame = t < 1 ? requestAnimationFrame(step) : 0;
  }
  step(start);
}
function settleNearPage() {
  clearTimeout(settleTimer);
  if (glideFrame || dragging) return;
  settleTimer = setTimeout(() => {
    const page = Math.min(prepared ? 2 : 1, Math.round(scrollY / innerHeight));
    const distance = Math.abs(page * innerHeight - scrollY);
    if (distance > .5) glideTo(page * innerHeight, 160 + 180 * distance / innerHeight);
  }, 145);
}
addEventListener("wheel", e => {
  if(e.ctrlKey || e.metaKey || e.defaultPrevented || !e.deltaY) return;
  interruptSnap();
  settleNearPage();
}, {passive:true});
addEventListener("pointerdown", () => { dragging = true; interruptSnap(); });
function releaseScroll() {
  dragging = false;
  settleNearPage();
}
addEventListener("pointerup", releaseScroll);
addEventListener("pointercancel", releaseScroll);
addEventListener("blur", releaseScroll);
addEventListener("keydown", e => {
  if (["PageUp","PageDown","Home","End","ArrowUp","ArrowDown"," "].includes(e.key)) {
    interruptSnap();
    settleNearPage();
  }
});
function renderScroll(now) {
  frame = 0;
  const dt = lastTime ? Math.min(48, now - lastTime) : 16;
  lastTime = now;
  // Critically damped spring, integrated in milliseconds. Preserve velocity
  // when the wheel reverses, but never overshoot the physical scroll range.
  const rate = .043, decay = Math.exp(-rate * dt);
  const offset = visualY - targetY, slope = velocity + rate * offset;
  const next = targetY + (offset + slope * dt) * decay;
  velocity = (velocity - rate * slope * dt) * decay;
  visualY = Math.max(0, Math.min(innerHeight * (prepared ? 2 : 1), next));
  if (visualY !== next) velocity = 0;
  if (reduce || Math.abs(targetY - visualY) < .5) {
    visualY = targetY;
    velocity = 0;
  }
  layout();
  if (visualY !== targetY) frame = requestAnimationFrame(renderScroll);
  else lastTime = 0;
}
addEventListener(
  "scroll",
  () => {
    const next = scrollY;
    settleNearPage();
    targetY = next;
    if (!frame) frame = requestAnimationFrame(renderScroll);
  },
  { passive: true },
);
addEventListener("resize", () => {
  interruptSnap();
  velocity = 0;
  visualY = targetY = scrollY;
  layout(true);
  settleNearPage();
});
layout();
if (!reduce && scrollY === 0) {
  stage.classList.add("opening");
  setTimeout(() => stage.classList.remove("opening"), 1350);
}
function wave(time) {
  if (progress < 0.46) {
    const w = cover.clientWidth,
      h = cover.clientHeight;
    if (cover.width !== w * 2 || cover.height !== h * 2) {
      cover.width = w * 2;
      cover.height = h * 2;
      pen.setTransform(2, 0, 0, 2, 0, 0);
    }
    pen.fillStyle = "#080d16";
    pen.fillRect(0, 0, w, h);
    const grad = pen.createLinearGradient(0, h, w, 0);
    for (const [i, v] of [
      "#203167",
      "#719fe9",
      "#ebf7ff",
      "#5294ed",
      "#e0b492",
    ].entries())
      grad.addColorStop(i / 4, v);
    pen.strokeStyle = grad;
    pen.lineWidth = 0.85;
    for (let j = 0; j < 98; j++) {
      const r = j / 97;
      pen.beginPath();
      for (let i = 0; i <= 170; i++) {
        const x = i / 170,
          a = 6 * x + 2 * r + time * 0.00045,
          y =
            0.63 +
            0.21 * Math.sin(a) +
            0.13 * Math.sin(9 * x - 3 * r + time * 0.0002) +
            0.44 * (r - 0.5) -
            0.21 * x;
        pen.lineTo(x * w, h * y);
      }
      pen.stroke();
    }
  }
  if (!reduce) requestAnimationFrame(wave);
}
wave(0);

function setupPointer() {
  const enabled = matchMedia(
    "(hover:hover) and (pointer:fine) and (prefers-reduced-motion:no-preference)",
  );
  if (!enabled.matches) return;
  const pointer = document.createElement("div");
  pointer.id = "pointer";
  pointer.hidden = true;
  pointer.setAttribute("aria-hidden", "true");
  document.body.append(pointer);
  function hide() {
    pointer.hidden = true;
    document.body.classList.remove("tracking");
    pointer.className = "";
  }
  function move(e) {
    if (
      !enabled.matches ||
      e.pointerType === "touch" ||
      e.target.closest("#plot,select,#desk,dialog")
    )
      return hide();
    pointer.hidden = false;
    document.body.classList.add("tracking");
    pointer.style.transform =
      "translate3d(" + e.clientX + "px," + e.clientY + "px,0)";
    const book = !!e.target.closest("#books,#ladderSettings");
    pointer.classList.toggle("book-dot",book);
    pointer.classList.toggle("hot", !book && !!e.target.closest("button,tbody tr"));
  }
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerover", move);
  document.addEventListener("pointerdown", () => pointer.classList.add("down"));
  document.addEventListener("pointerup", () =>
    pointer.classList.remove("down"),
  );
  document.documentElement.addEventListener("pointerleave", hide);
  window.addEventListener("blur", hide);
  enabled.addEventListener("change", hide);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Tab") hide();
  });
  function decorate() {
    for (const btn of document.querySelectorAll(
      ".actions button,#filters button,#chart button,#now",
    )) {
      if (btn.dataset.label) continue;
      const title = btn.textContent.trim();
      btn.dataset.label = title;
      btn.setAttribute("aria-label", title);
      const text = document.createElement("span");
      text.textContent = title;
      btn.replaceChildren(text);
      btn.classList.add("roll");
    }
  }
  decorate();
  new MutationObserver(decorate).observe($("filters"), { childList: true });
  for (const btn of document.querySelectorAll(
    ".top nav button,.stats button,.headline button",
  )) {
    const label = btn.textContent.trim();
    btn.classList.add("lettered");
    btn.setAttribute("aria-label", label);
    const letters = Array.from(label, (c) => {
      const span = document.createElement("span");
      span.textContent = c;
      return span;
    });
    btn.replaceChildren(...letters);
    function ripple(e) {
      if (!enabled.matches) return;
      letters.forEach((letter, i) => {
        letter.getAnimations().forEach((a) => a.cancel());
        letter.animate(
          [{ opacity: 1 }, { opacity: 0.06, offset: 0.32 }, { opacity: 1 }],
          {
            duration: 325,
            delay: (e.type === "pointerenter" ? i : letters.length - i) * 34,
            easing: "ease-out",
          },
        );
      });
    }
    btn.addEventListener("pointerenter", ripple);
    btn.addEventListener("pointerleave", ripple);
  }
}
setupPointer();



