// The dashboard page: self-contained, no libraries. Everything from the night is put in with
// textContent, never as HTML: messages hold model and tool output. SPEC.md section 20.

const STYLE = `body{font:14px/1.45 system-ui,sans-serif;margin:0 auto;max-width:64rem;padding:1rem;color:#1c1c1c;background:#fff}
h1{font-size:1.35rem;margin:0}h2{font-size:1.05rem;border-bottom:1px solid #ddd;margin:1.6rem 0 .5rem}
#head{display:flex;flex-wrap:wrap;gap:1.5rem;margin-top:.6rem}#head b{display:block;font-size:1.25rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:.25rem .5rem;text-align:left;vertical-align:top;overflow-wrap:anywhere}
svg{width:100%;height:auto;font-size:11px;fill:currentColor}
pre{background:#f4f4f4;padding:.6rem;max-height:24rem;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.warn{color:#b3261e}.muted{opacity:.7}
@media(prefers-color-scheme:dark){body{color:#e6e6e6;background:#151515}pre{background:#222}th,td,h2{border-color:#444}.warn{color:#ff8a80}}`;

const SCRIPT = `
"use strict";
const byId = (id) => document.getElementById(id);
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}
function table(id, head, rows, empty) {
  if (rows.length === 0) return byId(id).replaceChildren(el("p", empty, "muted"));
  const out = el("table");
  for (const [i, cells] of [head, ...rows].entries()) {
    const row = out.insertRow();
    for (const cell of cells) row.append(el(i === 0 ? "th" : "td", cell));
  }
  byId(id).replaceChildren(out);
}
const clock = (time) => (time ? new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "");
function duration(ms) {
  const minutes = Math.floor(ms / 60000);
  return Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}
const percent = (score) => (score === undefined ? "-" : score.toFixed(1) + "%");
function svg(tag, attributes, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const name in attributes) node.setAttribute(name, attributes[name]);
  if (text !== undefined) node.textContent = String(text);
  return node;
}
function chart(data) {
  const kills = data.killsOverTime;
  if (kills.length === 0) return byId("chart").replaceChildren(el("p", "No kills yet.", "muted"));
  const width = 640, height = 200, left = 32, right = 12, top = 10, bottom = 22;
  const start = Date.parse(data.startedAt);
  const end = Math.max(start + data.elapsedMs, Date.parse(kills[kills.length - 1].time), start + 1);
  const most = kills.length;
  const x = (time) => left + ((time - start) / (end - start)) * (width - left - right);
  const y = (total) => height - bottom - (total / most) * (height - top - bottom);
  const picture = svg("svg", { viewBox: "0 0 " + width + " " + height, role: "img", "aria-label": "Kills over time" });
  let line = "M" + x(start) + " " + y(0);
  for (const kill of kills) line += " H" + x(Date.parse(kill.time)) + " V" + y(kill.total);
  line += " H" + x(end);
  picture.append(
    svg("path", { d: "M" + left + " " + top + " V" + y(0) + " H" + (width - right), fill: "none", stroke: "#888" }),
    svg("path", { d: line, fill: "none", stroke: "#2e7d32", "stroke-width": 2 }),
    svg("text", { x: left - 6, y: y(most) + 4, "text-anchor": "end" }, most),
    svg("text", { x: left - 6, y: y(0) + 4, "text-anchor": "end" }, 0),
    svg("text", { x: left, y: height - 6 }, clock(start)),
    svg("text", { x: width - right, y: height - 6, "text-anchor": "end" }, clock(end)),
  );
  for (const kill of kills) {
    const dot = svg("circle", { cx: x(Date.parse(kill.time)), cy: y(kill.total), r: 3, fill: "#2e7d32" });
    dot.append(svg("title", {}, clock(kill.time) + " " + kill.label));
    picture.append(dot);
  }
  byId("chart").replaceChildren(picture);
}
function render(data) {
  byId("title").textContent = data.night ? "Night " + data.night : "No night yet";
  const state = data.status === "running" ? "running, last event " + clock(data.lastEventAt) : data.status;
  const figures = [
    ["State", state],
    ["Elapsed", duration(data.elapsedMs)],
    ["Kills", data.kills],
    ["Spend", "$" + data.spentUsd.toFixed(2) + " of $" + data.budgetUsd.toFixed(2)],
    ...data.disk.map((d) => [
      "Free for " + d.folder, (d.freeMb / 1024).toFixed(1) + " GB", d.freeMb < data.minFreeMb ? "warn" : "",
    ]),
  ];
  byId("head").replaceChildren(...figures.map(([name, value, cls]) => {
    const box = el("div", name, cls);
    box.append(el("b", value));
    return box;
  }));
  table("workers", ["Worker", "Job", "Step", "Since"], data.workers.map((w) => [
    w.name, w.job || (data.countsDerived ? "not recorded" : "idle"), w.step ? w.step + " of " + w.of + " (" + w.stepName + ")" : "", clock(w.since),
  ]), "No workers.");
  chart(data);
  table("units", ["Unit", "Survivors", "Killed", "Equivalent", "Dead", "Score before", "Score after"], data.units.map((u) => [
    u.name, u.survivors === undefined ? "-" : u.survivors, u.killed, u.equivalent, u.dead, percent(u.before), percent(u.after),
  ]), "No unit scanned yet.");
  const states = ["queued", "leased", "done", "failed", "dead"];
  table("counts", ["Job", ...states], Object.entries(data.counts).map(([kind, c]) => [kind, ...states.map((s) => c[s] || 0)]), "No jobs yet.");
  byId("derived").textContent = data.countsDerived ? "Worked out from the log: this night did not record its queue." : "";
  table("restarts", ["Time", "Resumed from"], data.restarts.map((r) => [clock(r.time), r.resumed.join("; ") || "no step to resume"]), "None.");
  table("witnesses", ["Time", "Mutant", "Case"], data.witnesses.map((w) => [clock(w.time), w.label, w.case]).reverse(), "None.");
  table("reviews", ["Time", "Mutant", "Verdict", "Notes"], data.reviews.map((r) => [clock(r.time), r.label, r.verdict, r.detail]).reverse(), "None.");
  table("models", ["Model", "What", "At", "Until"], data.modelsUsedUp.map((m) => [m.model, m.what, clock(m.time), m.until]), "None used up.");
  const d = data.deferrals;
  byId("deferred").textContent = d.outage + " outage, " + d.rateLimit + " rate limit, " + d.other + " other";
  table("deferrals", ["Time", "What"], d.recent.map((e) => [clock(e.time), e.message]).reverse(), "None.");
  const log = byId("log");
  const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
  log.textContent = data.log.map((e) => clock(e.time) + " " + e.agent.padEnd(8) + " " + e.message).join("\\n");
  if (atEnd) log.scrollTop = log.scrollHeight;
}
let loading = false, again = false;
async function refresh() {
  if (loading) return (again = true);
  loading = true;
  try {
    const response = await fetch("/summary");
    if (!response.ok) throw new Error("HTTP " + response.status);
    render(await response.json());
    byId("problem").textContent = "";
  } catch (error) {
    byId("problem").textContent = "Cannot reach the dashboard: " + error.message;
  }
  loading = false;
  if (again) {
    again = false;
    setTimeout(refresh, 500);
  }
}
let soon;
new EventSource("/events").onmessage = () => {
  if (!soon) soon = setTimeout(() => { soon = undefined; refresh(); }, 500);
};
setInterval(refresh, 10000);
refresh();
`;

const section = (title: string, id: string, extra = "") => `<h2>${title}</h2>${extra}<div class="scroll" id="${id}"></div>`;

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Graveyard Shift</title>
<style>${STYLE}</style>
</head>
<body>
<h1 id="title">Graveyard Shift</h1>
<p class="warn" id="problem"></p>
<div id="head"></div>
${section("Workers", "workers")}
${section("Kills over time", "chart")}
${section("Units", "units")}
${section("Queue", "counts", '<p class="muted" id="derived"></p>')}
${section("Restarts", "restarts")}
${section("Witnesses", "witnesses")}
${section("Reviews", "reviews")}
${section("Models used up", "models")}
${section("Deferrals", "deferrals", '<p id="deferred"></p>')}
<h2>Log</h2>
<pre id="log"></pre>
<script>${SCRIPT}</script>
</body>
</html>
`;
