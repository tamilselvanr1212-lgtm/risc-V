// ============================================================
// FRONTEND — pure rendering layer (Module 3, browser half).
// Holds NO pipeline/hazard logic of its own. Every "what happens
// next?" question is sent to the backend function at API_URL;
// this file only draws whatever state comes back. Tabs are a
// UI-only concept — Module 1 and Module 2's tabs mirror the same
// `current` / `lastEvent` state that drives the Module 3 simulator.
// ============================================================
const API_URL = "/.netlify/functions/step";

const STAGES = ["IF", "ID", "EX", "MEM", "WB"];
const STAGE_FULL = { IF: "Instr. Fetch", ID: "Decode / Reg Read", EX: "Execute / ALU", MEM: "Memory Access", WB: "Write Back" };
const MAX_BACK_HISTORY = 200;
const MAX_RUN_STEPS = 400;
const BUILTIN_KEYS = ["hazard", "forward", "branch", "noHazard"];

let current = null;      // last state received from backend
let lastEvent = null;    // last {type, reg, from, branch} from backend
let programText = [];    // instruction text list, loaded once at reset
let programData = [];    // full instruction objects — resent with every step
let programKey = "hazard";
let history = [];        // client-side derived cycle x instruction trace
let logLines = [];
let playing = false, playTimer = null, running = false;
let backStack = [];      // snapshots for Step Back
let programCatalog = []; // [{key,label,blurb}] from the backend

async function callApi(payload) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Backend returned ${res.status}`);
  return res.json();
}

function showApiError(err) {
  const existing = document.getElementById("apiErrorBox");
  if (existing) return;
  const box = document.createElement("div");
  box.className = "api-error";
  box.id = "apiErrorBox";
  box.innerHTML = `<b>Couldn't reach the backend function</b> (${err.message}).<br>
    If you're running this locally, start it with <code>netlify dev</code> so <code>/.netlify/functions/step</code> is served alongside the frontend — opening <code>index.html</code> directly won't work, since every module's logic lives server-side.`;
  document.querySelector(".wrap").insertBefore(box, document.getElementById("tabbar"));
}

// ============================================================
// Tab navigation
// ============================================================
function switchTab(name) {
  document.querySelectorAll(".tabbtn").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tabpanel").forEach((p) => p.classList.toggle("active", p.id === "tab-" + name));
}
document.querySelectorAll(".tabbtn").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
document.querySelectorAll("[data-goto]").forEach((el) => el.addEventListener("click", () => switchTab(el.dataset.goto)));
document.getElementById("gotoAssemblerBtn").addEventListener("click", () => switchTab("module4"));

// ============================================================
// Program list (shared by Module 3's dropdown)
// ============================================================
async function loadProgramList() {
  const select = document.getElementById("programSelect");
  try {
    const data = await callApi({ action: "programs" });
    programCatalog = data.programs;
    select.innerHTML = programCatalog.map((p) => `<option value="${p.key}">${p.label}</option>`).join("") + `<option value="custom">Custom (from Module 4)</option>`;
    select.value = programKey;
    updateBlurb();
  } catch (err) {
    programCatalog = [
      { key: "hazard", label: "Load-Use Hazard", blurb: "Classic RAW hazard." },
      { key: "forward", label: "Forwarding Chain", blurb: "Back-to-back dependent adds." },
      { key: "branch", label: "Control Hazard (Branch)", blurb: "BEQ resolves in EX." },
      { key: "noHazard", label: "No-Hazard Baseline", blurb: "Independent instructions." },
    ];
    select.innerHTML = programCatalog.map((p) => `<option value="${p.key}">${p.label}</option>`).join("") + `<option value="custom">Custom (from Module 4)</option>`;
    showApiError(err);
  }
}
function updateBlurb() {
  const p = programCatalog.find((p) => p.key === programKey);
  document.getElementById("progBlurb").textContent = p ? p.blurb : (programKey === "custom" ? "Written in Module 4 · Assembler." : "");
}

// ============================================================
// Reset / Step (Module 3 driving Modules 1 & 2)
// ============================================================
async function doReset() {
  stopPlay();
  setLoading(true);
  try {
    const payload = { action: "reset", program: programKey };
    if (programKey === "custom") payload.customText = document.getElementById("customText").value;
    const data = await callApi(payload);
    if (data.error === "assemble") {
      const box = document.getElementById("assembleErrors");
      box.innerHTML = data.errors.map((e) => `<div>${e}</div>`).join("");
      switchTab("module4");
      setLoading(false);
      document.getElementById("stepBtn").disabled = true;
      document.getElementById("runEndBtn").disabled = true;
      document.getElementById("playBtn").disabled = true;
      return;
    }
    document.getElementById("assembleErrors").innerHTML = "";
    current = data.state;
    programText = data.program;
    programData = data.programData;
    history = [];
    logLines = [data.log];
    lastEvent = null;
    backStack = [];
    document.getElementById("progList").innerHTML = programText.map((t) => `<code>${t}</code>`).join(" &nbsp;·&nbsp; ");
    render(true);
  } catch (err) {
    showApiError(err);
    setLoading(false);
  }
}

function snapshotForBack() {
  return {
    current: JSON.parse(JSON.stringify(current)),
    lastEvent: lastEvent ? JSON.parse(JSON.stringify(lastEvent)) : null,
    history: JSON.parse(JSON.stringify(history)),
    logLines: logLines.slice(),
  };
}

async function doStep(silent) {
  if (!current || current.finished) return;
  if (!silent) setLoading(true);
  try {
    backStack.push(snapshotForBack());
    if (backStack.length > MAX_BACK_HISTORY) backStack.shift();

    const data = await callApi({ action: "step", state: current, program: programData });
    current = data.state;
    lastEvent = data.event;
    logLines.unshift(data.log);
    logLines = logLines.slice(0, 6);

    STAGES.forEach((st) => {
      const instr = current.pipe[st];
      if (instr && instr.idx !== undefined) {
        let h = history.find((h) => h.idx === instr.idx && h.text === instr.text && !h.retiredCycle);
        if (!h) {
          h = { idx: instr.idx, text: instr.text, cells: {} };
          history.push(h);
        }
        h.cells[current.cycle] = st;
        if (st === "WB") h.retiredCycle = current.cycle;
      }
    });

    if (lastEvent.type === "flush" && lastEvent.branch && lastEvent.branch.squashed) {
      lastEvent.branch.squashed.forEach((sq) => {
        const h = history.find((h) => h.idx === sq.idx && h.text === sq.text);
        if (h) h.flushed = true;
      });
    }

    if (!silent) render(false);
    else { renderModule1Mini(); renderModule2Live(); } // keep the other tabs live even mid-autorun
  } catch (err) {
    showApiError(err);
    if (!silent) setLoading(false);
  }
}

function doStepBack() {
  if (backStack.length === 0) return;
  stopPlay();
  const snap = backStack.pop();
  current = snap.current;
  lastEvent = snap.lastEvent;
  history = snap.history;
  logLines = snap.logLines;
  render(false);
}

async function doRunToEnd() {
  if (!current || current.finished || running) return;
  running = true;
  setLoading(true);
  let guard = 0;
  while (current && !current.finished && guard < MAX_RUN_STEPS) {
    await doStep(true);
    guard++;
  }
  running = false;
  render(false);
}

function setLoading(isLoading) {
  ["stepBtn", "stepBackBtn", "runEndBtn", "playBtn"].forEach((id) => {
    document.getElementById(id).disabled = !!isLoading;
  });
}

// ============================================================
// Rendering — Module 3 (full simulator)
// ============================================================
function render(isReset) {
  if (!current) return;
  const pipe = current.pipe;
  const lastStall = lastEvent && lastEvent.type === "stall";
  const lastForward = lastEvent && lastEvent.type === "forward";
  const lastFlush = lastEvent && lastEvent.type === "flush";

  const row = document.getElementById("stageRow");
  row.innerHTML = "";
  STAGES.forEach((st) => {
    const instr = pipe[st];
    const isFlushTarget = lastFlush && !isReset && (st === "IF" || st === "ID") && !instr;
    const div = document.createElement("div");
    div.className = "stage"
      + (instr ? " active" : "")
      + (st === "EX" && lastStall && !isReset ? " stall" : "")
      + (isFlushTarget ? " flushed" : "");
    div.title = STAGE_FULL[st] + (instr ? `: ${instr.text}` : ": empty");
    div.innerHTML = `<div class="name">${st}</div><div class="full">${STAGE_FULL[st]}</div>
      <div class="instr ${instr ? "" : "empty"}">${instr ? instr.text : "—"}</div>`;
    if (st === "ID" && lastForward && !isReset) {
      div.innerHTML += `<div class="fwd-arrow">↗</div>`;
    }
    row.appendChild(div);
  });

  const table = document.getElementById("gridTable");
  const maxCycle = Math.max(current.cycle, 1);
  let thead = '<tr><th style="text-align:left">Instr \\ Cycle</th>' + Array.from({ length: maxCycle }, (_, i) => `<th>${i + 1}</th>`).join("") + "</tr>";
  const sortedHistory = history.slice().sort((a, b) => a.idx - b.idx);
  let rows = sortedHistory.map((h) => {
    let cells = "";
    const cycleKeys = Object.keys(h.cells).map(Number);
    const lastCycle = cycleKeys.length ? Math.max(...cycleKeys) : null;
    for (let c = 1; c <= maxCycle; c++) {
      const st = h.cells[c];
      if (!st) { cells += `<td></td>`; continue; }
      if (h.flushed && c === lastCycle) {
        cells += `<td class="cell-flush" title="Squashed — wrong-path fetch">✕</td>`;
      } else {
        cells += `<td class="cell c-${st}">${st}</td>`;
      }
    }
    const tag = h.flushed ? ` <span style="color:var(--red);font-weight:700">FLUSHED</span>` : "";
    return `<tr><td class="instr-label">I${h.idx + 1} <span style="color:var(--muted);font-weight:400">${h.text}</span>${tag}</td>${cells}</tr>`;
  }).join("");
  table.innerHTML = thead + rows;

  document.getElementById("regGrid").innerHTML = current.regs
    .map((v, i) => `<div class="reg${current.lastWriteReg === i ? " hot" : ""}" title="x${i}${i === 0 ? " is hardwired to 0" : ""}"><div class="rn">x${i}</div><div class="rv">${v}</div></div>`)
    .join("");

  document.getElementById("memGrid").innerHTML = (current.mem || [])
    .map((v, i) => `<div class="mem${current.lastMemWrite === i ? " hot" : ""}" title="word ${i} — byte address ${i * 4}"><div class="mn">m${i}</div><div class="mv">${v}</div></div>`)
    .join("");

  document.getElementById("statCycle").textContent = current.cycle;
  document.getElementById("statDone").textContent = current.retired;
  document.getElementById("statStall").textContent = current.stalls;
  document.getElementById("statFwd").textContent = current.fwds;
  document.getElementById("statFlush").textContent = current.flushes;
  const cpi = current.retired > 0 ? (current.cycle / current.retired).toFixed(2) : "0.00";
  document.getElementById("cpiBadge").textContent = "CPI " + cpi;

  const total = programText.length;
  document.getElementById("progressText").textContent = `${current.retired} / ${total}`;
  document.getElementById("progressFill").style.width = total ? `${Math.min(100, (current.retired / total) * 100)}%` : "0%";

  drawSparkline(document.getElementById("cpiSpark"), current.cpiHistory || []);

  document.getElementById("log").innerHTML = logLines.length
    ? logLines.map((l) => `<div>${l}</div>`).join("")
    : "<div>Press Step to begin issuing instructions.</div>";

  document.getElementById("stepBtn").disabled = current.finished;
  document.getElementById("stepBackBtn").disabled = backStack.length === 0;
  document.getElementById("runEndBtn").disabled = current.finished;
  document.getElementById("playBtn").disabled = current.finished;

  renderModule1Mini();
  renderModule2Live();
}

// ============================================================
// Rendering — Module 1 tab (live snapshot mirrors `current`)
// ============================================================
function renderModule1Mini() {
  const el = document.getElementById("m1MiniStages");
  const statsEl = document.getElementById("m1MiniStats");
  if (!el || !statsEl) return;
  if (!current) {
    el.innerHTML = STAGES.map((st) => `<div class="mini-stage"><div class="ms-name">${st}</div><div class="ms-instr">—</div></div>`).join("");
    statsEl.innerHTML = "";
    return;
  }
  el.innerHTML = STAGES.map((st) => {
    const instr = current.pipe[st];
    return `<div class="mini-stage${instr ? " filled" : ""}"><div class="ms-name">${st}</div><div class="ms-instr">${instr ? instr.text : "—"}</div></div>`;
  }).join("");
  const stats = [["Cycle", current.cycle], ["Retired", current.retired], ["Fetch Ptr", current.fetchPtr]];
  statsEl.innerHTML = stats.map(([l, v]) => `<div class="stat"><div class="v">${v}</div><div class="l">${l}</div></div>`).join("");
}

// ============================================================
// Rendering — Module 2 tab (live hazard-unit status)
// ============================================================
function renderModule2Live() {
  const badge = document.getElementById("m2LiveBadge");
  const log = document.getElementById("m2LiveLog");
  if (!badge || !log) return;
  if (!current || !lastEvent) {
    badge.className = "m2-badge";
    badge.textContent = "watching — open the Simulator tab";
    log.innerHTML = "No cycles run yet.";
    return;
  }
  const map = {
    forward: ["fwd", "↗ FORWARDING a value this cycle"],
    stall: ["stall", "⏸ STALL — bubble inserted this cycle"],
    flush: ["flush", "✕ FLUSH — branch taken, wrong-path squashed"],
    normal: ["proceed", "→ PROCEED — no hazard this cycle"],
    finished: ["proceed", "✓ Program finished"],
  };
  const [cls, label] = map[lastEvent.type] || ["proceed", "→ PROCEED"];
  badge.className = "m2-badge " + cls;
  badge.textContent = label;
  log.innerHTML = logLines.slice(0, 4).map((l) => `<div>${l}</div>`).join("");
}

function drawSparkline(svg, values) {
  if (!values.length) { svg.innerHTML = ""; return; }
  const w = 300, h = 60, pad = 4;
  const max = Math.max(2, ...values);
  const min = 0;
  const stepX = values.length > 1 ? (w - pad * 2) / (values.length - 1) : 0;
  const pts = values.map((v, i) => {
    const x = pad + i * stepX;
    const y = h - pad - ((v - min) / (max - min || 1)) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  const idealY = h - pad - ((1 - min) / (max - min || 1)) * (h - pad * 2);
  svg.innerHTML = `
    <line x1="${pad}" y1="${idealY.toFixed(1)}" x2="${w - pad}" y2="${idealY.toFixed(1)}" stroke="var(--muted)" stroke-dasharray="3,3" stroke-width="1"/>
    <polyline points="${pts}" fill="none" stroke="var(--cyan)" stroke-width="2"/>
  `;
}

// ============================================================
// Autoplay
// ============================================================
function getSpeed() {
  return parseInt(document.getElementById("speedRange").value, 10) || 700;
}
function startPlay() {
  playing = true;
  document.getElementById("playBtn").textContent = "Pause ⏸";
  const tick = async () => {
    if (!current || current.finished) { stopPlay(); return; }
    await doStep(false);
    if (playing) playTimer = setTimeout(tick, getSpeed());
  };
  playTimer = setTimeout(tick, getSpeed());
}
function stopPlay() {
  playing = false;
  document.getElementById("playBtn").textContent = "Auto-Play ▸▸";
  clearTimeout(playTimer);
}

// ============================================================
// CSV export
// ============================================================
function exportCsv() {
  if (!current) return;
  const maxCycle = Math.max(current.cycle, 1);
  const rows = [["Instruction", ...Array.from({ length: maxCycle }, (_, i) => `Cycle ${i + 1}`)]];
  history.slice().sort((a, b) => a.idx - b.idx).forEach((h) => {
    const row = [`I${h.idx + 1}: ${h.text}`];
    for (let c = 1; c <= maxCycle; c++) row.push(h.cells[c] || (h.flushed && c === Math.max(...Object.keys(h.cells).map(Number)) ? "FLUSHED" : ""));
    rows.push(row);
  });
  rows.push([]);
  rows.push(["Cycles", current.cycle]);
  rows.push(["Retired", current.retired]);
  rows.push(["Stalls", current.stalls]);
  rows.push(["Forwards", current.fwds]);
  rows.push(["Flushes", current.flushes]);
  rows.push(["CPI", current.retired > 0 ? (current.cycle / current.retired).toFixed(3) : "0"]);
  const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `pipeline-trace-${programKey}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ============================================================
// Theme
// ============================================================
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  document.getElementById("themeBtn").textContent = theme === "light" ? "☀" : "☾";
  try { localStorage.setItem("rv32i-theme", theme); } catch (e) {}
}
function initTheme() {
  let theme = "dark";
  try { theme = localStorage.getItem("rv32i-theme") || "dark"; } catch (e) {}
  applyTheme(theme);
}

// ============================================================
// Results & Analytics — runs every built-in program against the
// real backend, start to finish, and charts the actual numbers.
// ============================================================
async function runProgramToCompletion(key) {
  const reset = await callApi({ action: "reset", program: key });
  let state = reset.state;
  const program = reset.programData;
  let guard = 0;
  while (!state.finished && guard < MAX_RUN_STEPS) {
    const r = await callApi({ action: "step", state, program });
    state = r.state;
    guard++;
  }
  const label = (programCatalog.find((p) => p.key === key) || {}).label || key;
  return {
    key, label,
    instructions: program.length,
    retired: state.retired,
    cycles: state.cycle,
    stalls: state.stalls,
    fwds: state.fwds,
    flushes: state.flushes,
    cpi: state.retired > 0 ? state.cycle / state.retired : 0,
  };
}

async function runComparison() {
  const btn = document.getElementById("runComparisonBtn");
  const status = document.getElementById("resultsStatus");
  btn.disabled = true;
  const results = [];
  try {
    for (const key of BUILTIN_KEYS) {
      status.textContent = `Running ${key}…`;
      results.push(await runProgramToCompletion(key));
    }
    status.textContent = `Done — ${results.length} programs run against the live backend.`;
    renderResults(results);
  } catch (err) {
    showApiError(err);
    status.textContent = "Comparison failed — see error above.";
  } finally {
    btn.disabled = false;
  }
}

function renderResults(results) {
  drawCpiBarChart(document.getElementById("cpiBarChart"), results);
  drawBreakdownChart(document.getElementById("breakdownChart"), results);

  const table = document.getElementById("resultsTable");
  const header = `<tr><th style="text-align:left">Program</th><th>Instr.</th><th>Cycles</th><th>Stalls</th><th>Fwds</th><th>Flush</th><th>CPI</th></tr>`;
  const rows = results.map((r) => `<tr>
      <td class="instr-label">${r.label}</td>
      <td>${r.retired}${r.retired !== r.instructions ? ` / ${r.instructions}` : ""}</td>
      <td>${r.cycles}</td>
      <td>${r.stalls}</td>
      <td>${r.fwds}</td>
      <td>${r.flushes}</td>
      <td><b>${r.cpi.toFixed(2)}</b></td>
    </tr>`).join("");
  table.innerHTML = header + rows;
}

function svgEl(tag, attrs) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v));
  return e;
}

function chartFrame(svg) {
  svg.innerHTML = "";
  return { W: 560, H: 300, padL: 40, padR: 20, padT: 20, padB: 60 };
}

function drawCpiBarChart(svg, results) {
  const { W, H, padL, padR, padT, padB } = chartFrame(svg);
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const maxVal = Math.max(2, ...results.map((r) => r.cpi)) * 1.15;
  const bw = plotW / results.length;

  // gridlines
  for (let i = 0; i <= 4; i++) {
    const y = padT + plotH - (i / 4) * plotH;
    svg.appendChild(svgEl("line", { x1: padL, y1: y, x2: W - padR, y2: y, stroke: "var(--line)", "stroke-width": 1 }));
    const txt = svgEl("text", { x: padL - 8, y: y + 4, "text-anchor": "end", "font-size": 10, fill: "var(--muted)", "font-family": "JetBrains Mono, monospace" });
    txt.textContent = ((maxVal * i) / 4).toFixed(1);
    svg.appendChild(txt);
  }

  results.forEach((r, i) => {
    const barH = (r.cpi / maxVal) * plotH;
    const x = padL + i * bw + bw * 0.2;
    const y = padT + plotH - barH;
    const w = bw * 0.6;
    svg.appendChild(svgEl("rect", { x, y, width: w, height: Math.max(barH, 1), fill: "var(--cyan)", rx: 2 }));
    const val = svgEl("text", { x: x + w / 2, y: y - 8, "text-anchor": "middle", "font-size": 12, fill: "var(--text)", "font-family": "JetBrains Mono, monospace", "font-weight": "700" });
    val.textContent = r.cpi.toFixed(2);
    svg.appendChild(val);
    const lbl = svgEl("text", { x: x + w / 2, y: H - padB + 18, "text-anchor": "middle", "font-size": 10, fill: "var(--muted)", "font-family": "JetBrains Mono, monospace" });
    r.label.split(" ").forEach((word, li) => {
      const tspan = svgEl("tspan", { x: x + w / 2, dy: li === 0 ? 0 : 12 });
      tspan.textContent = word;
      lbl.appendChild(tspan);
    });
    svg.appendChild(lbl);
  });
}

function drawBreakdownChart(svg, results) {
  const { W, H, padL, padR, padT, padB } = chartFrame(svg);
  const plotW = W - padL - padR, plotH = H - padT - padB - 16;
  const top = padT + 16;
  const maxTotal = Math.max(1, ...results.map((r) => r.stalls + r.fwds + r.flushes)) * 1.15;
  const bw = plotW / results.length;
  const colors = { stalls: "var(--amber)", fwds: "var(--green)", flushes: "var(--red)" };

  // legend
  const legendItems = [["stalls", "Stalls"], ["fwds", "Forwards"], ["flushes", "Flushes"]];
  legendItems.forEach(([key, label], i) => {
    const lx = padL + i * 110;
    svg.appendChild(svgEl("rect", { x: lx, y: 2, width: 10, height: 10, fill: colors[key], rx: 2 }));
    const t = svgEl("text", { x: lx + 15, y: 11, "font-size": 10, fill: "var(--muted)", "font-family": "JetBrains Mono, monospace" });
    t.textContent = label;
    svg.appendChild(t);
  });

  for (let i = 0; i <= 4; i++) {
    const y = top + plotH - (i / 4) * plotH;
    svg.appendChild(svgEl("line", { x1: padL, y1: y, x2: W - padR, y2: y, stroke: "var(--line)", "stroke-width": 1 }));
    const txt = svgEl("text", { x: padL - 8, y: y + 4, "text-anchor": "end", "font-size": 10, fill: "var(--muted)", "font-family": "JetBrains Mono, monospace" });
    txt.textContent = Math.round((maxTotal * i) / 4);
    svg.appendChild(txt);
  }

  results.forEach((r, i) => {
    const x = padL + i * bw + bw * 0.2;
    const w = bw * 0.6;
    let yCursor = top + plotH;
    [["stalls", r.stalls], ["fwds", r.fwds], ["flushes", r.flushes]].forEach(([key, val]) => {
      const segH = (val / maxTotal) * plotH;
      if (segH > 0) {
        svg.appendChild(svgEl("rect", { x, y: yCursor - segH, width: w, height: segH, fill: colors[key] }));
      }
      yCursor -= segH;
    });
    const lbl = svgEl("text", { x: x + w / 2, y: H - padB + 18, "text-anchor": "middle", "font-size": 10, fill: "var(--muted)", "font-family": "JetBrains Mono, monospace" });
    r.label.split(" ").forEach((word, li) => {
      const tspan = svgEl("tspan", { x: x + w / 2, dy: li === 0 ? 0 : 12 });
      tspan.textContent = word;
      lbl.appendChild(tspan);
    });
    svg.appendChild(lbl);
  });
}

// ============================================================
// Wiring
// ============================================================
document.getElementById("stepBtn").addEventListener("click", () => doStep(false));
document.getElementById("stepBackBtn").addEventListener("click", doStepBack);
document.getElementById("runEndBtn").addEventListener("click", doRunToEnd);
document.getElementById("resetBtn").addEventListener("click", () => { stopPlay(); doReset(); });
document.getElementById("playBtn").addEventListener("click", () => (playing ? stopPlay() : startPlay()));
document.getElementById("exportBtn").addEventListener("click", exportCsv);
document.getElementById("themeBtn").addEventListener("click", () => {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  applyTheme(cur === "dark" ? "light" : "dark");
});
document.getElementById("programSelect").addEventListener("change", (e) => {
  programKey = e.target.value;
  document.getElementById("customNote").classList.toggle("open", programKey === "custom");
  updateBlurb();
  doReset();
});
document.getElementById("assembleBtn").addEventListener("click", async () => {
  programKey = "custom";
  document.getElementById("programSelect").value = "custom";
  document.getElementById("customNote").classList.add("open");
  updateBlurb();
  await doReset();
  if (current) {
    document.getElementById("assembleErrors").innerHTML = `<div class="assemble-success">Assembled ${programText.length} instruction(s) — loaded into Module 3.</div>`;
    switchTab("module3");
  }
});
document.getElementById("runComparisonBtn").addEventListener("click", runComparison);

document.addEventListener("keydown", (e) => {
  const tag = (e.target && e.target.tagName) || "";
  if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return;
  const activePanel = document.querySelector(".tabpanel.active");
  if (!activePanel || activePanel.id !== "tab-module3") return; // shortcuts only act on the simulator tab
  if (e.code === "Space") { e.preventDefault(); doStep(false); }
  else if (e.key === "b" || e.key === "B") doStepBack();
  else if (e.key === "p" || e.key === "P") (playing ? stopPlay() : startPlay());
  else if (e.key === "r" || e.key === "R") { stopPlay(); doReset(); }
});

initTheme();
renderModule1Mini();
renderModule2Live();
loadProgramList().then(doReset);
