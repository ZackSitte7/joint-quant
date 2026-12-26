const desk = $("desk");
let loaded = false,
  prepared = false;
function sendPreset() {
  if (loaded && prepared)
    desk.contentWindow.postMessage(
      { products, contract: current?.series?{...current,options:undefined}:current, day, period: +$("period").value * 60 },
      "*",
    );
}
function prepareDesk() {
  prepared = true;
  selectBooks();
  document.body.style.height = "300dvh";
  if (!desk.hasAttribute("src") || desk.src.includes("fixed=1")) desk.src = "desk.html"+(!live?"?practice=1":chartCompanion?"?charts=5354":"");
  sendPreset();
}
function closeDesk() {
  if(current?.series)resetPlan();
  prepared = false;
  document.body.style.height = "";
  expandDesk(0);
  terminal.style.visibility = "hidden";
}
window.addEventListener("message", (e) => {
  if (e.source !== desk.contentWindow) return;
  if (e.data === "ready") {
    loaded = true;
    sendPreset();
  }
  if (e.data === "select") play(0);
  if (e.data === "hover") play(1 + Math.floor(Math.random() * 5));
  if (prepared && Number.isFinite(e.data?.scrollDelta)) {
    interruptSnap();
    window.scrollBy({ top: e.data.scrollDelta, behavior: "instant" });
  }
});
$("period").addEventListener("change", sendPreset);

// Continue the home/calendar grid along the same two scroll-driven axes.
let lastProgress = -1;
function expandDesk(p, force = false) {
  if(current?.series)$("connection").style.display=p>0?"none":"";
  if (!force && lastProgress === p) return;
  lastProgress = p;
  const moving = p > 0 && p < 1;
  const axes = ruleProgress(p);
  const startX = innerWidth <= 800 ? 50 : 31;
  const width = parseFloat(terminal.style.getPropertyValue("--bookWidth")) || 321;
  const height = parseFloat(getComputedStyle(terminal).getPropertyValue("--head"));
  const x = `calc(${startX * (1 - axes.x)}% + ${width * axes.x}px)`;
  const y = `calc(${21 * (1 - axes.y)}% + ${height * axes.y}px)`;
  for (const grid of [stage, terminal]) {
    grid.style.setProperty("--x", x);
    grid.style.setProperty("--y", y);
  }
  stage.classList.toggle("desk-grid", moving);
  terminal.classList.toggle("desk-grid", moving);
  stage.style.visibility = p === 1 ? "hidden" : "";
  stage.inert = p > 0;
  terminal.inert = p < 1;
  stage.style.setProperty("--out", 1 - phase(p, .08, .48));
  stage.style.setProperty("--head-out", 1 - phase(p, .36, .66));
  terminal.style.setProperty("--head-in", phase(p, .66, .96));
  const incoming = phase(p, .48, .93);
  terminal.style.setProperty("--in", incoming);
  terminal.style.visibility = incoming ? "visible" : "hidden";
  terminal.style.pointerEvents = p === 1 ? "auto" : "none";
  if (moving && p < .5 && !$("detail").hidden) draw();
  if (p === 1 && settings.hidden && !terminal.contains(document.activeElement)) {
    document.querySelector("#pointer")?.setAttribute("hidden", "");
    desk.focus({ preventScroll: true });
  }
}
