// ============================================================
// BACKEND — Netlify Function
// This is Module 1 (pipeline core) + Module 2 (hazard detection &
// forwarding unit) + a small Module 4 (assembler), re-implemented as
// the server-side "brain" of the simulator. The frontend never computes
// pipeline state itself — it only renders whatever this function returns.
// That mirrors the real split: the RTL/FPGA is the source of truth,
// the browser just displays it. The backend is stateless, so the frontend
// carries both the pipeline state AND the active program (returned once
// at reset) on every step request.
// ============================================================

const STAGES = ["IF", "ID", "EX", "MEM", "WB"];
const REG_COUNT = 16;
const MEM_WORDS = 16;

// ---------- Built-in demo programs ----------
// type: R (rd,rs1,rs2,op), I (rd,rs1,val — ADDI), LOAD (rd,rs1,offset —
// 1-cycle load-use latency), STORE (rs1,rs2,offset — no rd),
// BRANCH (rs1,rs2,target — resolved in EX, 2-cycle flush if taken).
const PROGRAMS = {
  hazard: {
    label: "Load-Use Hazard",
    blurb: "Classic RAW hazard: a LOAD's result is needed one instruction later, forcing a 1-cycle stall.",
    program: [
      { text: "ADDI x1,x0,5",  type: "I",      rd: 1, rs1: 0, rs2: null, val: 5 },
      { text: "ADDI x2,x0,10", type: "I",      rd: 2, rs1: 0, rs2: null, val: 10 },
      { text: "ADD x3,x1,x2",  type: "R",      rd: 3, rs1: 1, rs2: 2, op: "add" },
      { text: "LW x4,0(x3)",   type: "LOAD",   rd: 4, rs1: 3, rs2: null, offset: 0 },
      { text: "SUB x5,x4,x1",  type: "R",      rd: 5, rs1: 4, rs2: 1, op: "sub" },
      { text: "SW x5,4(x3)",   type: "STORE",  rd: null, rs1: 3, rs2: 5, offset: 4 },
      { text: "ADD x6,x5,x2",  type: "R",      rd: 6, rs1: 5, rs2: 2, op: "add" },
    ],
  },
  forward: {
    label: "Forwarding Chain",
    blurb: "Every instruction needs the value the one before it just computed — a forward fires almost every cycle, no stalls.",
    program: [
      { text: "ADDI x1,x0,1", type: "I", rd: 1, rs1: 0, rs2: null, val: 1 },
      { text: "ADD x2,x1,x1", type: "R", rd: 2, rs1: 1, rs2: 1, op: "add" },
      { text: "ADD x3,x2,x2", type: "R", rd: 3, rs1: 2, rs2: 2, op: "add" },
      { text: "ADD x4,x3,x3", type: "R", rd: 4, rs1: 3, rs2: 3, op: "add" },
      { text: "ADD x5,x4,x4", type: "R", rd: 5, rs1: 4, rs2: 4, op: "add" },
    ],
  },
  branch: {
    label: "Control Hazard (Branch)",
    blurb: "BEQ resolves in EX. Two wrong-path instructions have already been fetched by then and must be flushed if the branch is taken.",
    program: [
      { text: "ADDI x1,x0,4",   type: "I",      rd: 1, rs1: 0, rs2: null, val: 4 },
      { text: "ADDI x2,x0,4",   type: "I",      rd: 2, rs1: 0, rs2: null, val: 4 },
      { text: "BEQ x1,x2,5",    type: "BRANCH", rd: null, rs1: 1, rs2: 2, target: 5 },
      { text: "ADDI x6,x0,99",  type: "I",      rd: 6, rs1: 0, rs2: null, val: 99 },
      { text: "ADDI x7,x0,99",  type: "I",      rd: 7, rs1: 0, rs2: null, val: 99 },
      { text: "ADD x3,x1,x2",   type: "R",      rd: 3, rs1: 1, rs2: 2, op: "add" },
      { text: "ADD x4,x3,x2",   type: "R",      rd: 4, rs1: 3, rs2: 2, op: "add" },
    ],
  },
  noHazard: {
    label: "No-Hazard Baseline",
    blurb: "Fully independent instructions — nothing to stall or forward. This is the CPI = 1 ideal case for comparison.",
    program: [
      { text: "ADDI x1,x0,1", type: "I", rd: 1, rs1: 0, rs2: null, val: 1 },
      { text: "ADDI x2,x0,2", type: "I", rd: 2, rs1: 0, rs2: null, val: 2 },
      { text: "ADDI x3,x0,3", type: "I", rd: 3, rs1: 0, rs2: null, val: 3 },
      { text: "ADDI x4,x0,4", type: "I", rd: 4, rs1: 0, rs2: null, val: 4 },
      { text: "ADDI x5,x0,5", type: "I", rd: 5, rs1: 0, rs2: null, val: 5 },
    ],
  },
};

function defaultMem() {
  return Array.from({ length: MEM_WORDS }, (_, i) => (i + 1) * 10);
}

// ---------- Module 4 — tiny assembler for custom programs ----------
// Supported mnemonics: ADDI xd,xs1,imm | ADD/SUB xd,xs1,xs2 |
// LW xd,offset(xs1) | SW xs2,offset(xs1) | BEQ xs1,xs2,targetIndex
function assemble(sourceText) {
  const lines = String(sourceText || "")
    .split("\n")
    .map((l) => l.replace(/#.*/, "").trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) return { errors: ["Program is empty — write at least one instruction."] };
  if (lines.length > 12) return { errors: ["Max 12 instructions for the visualizer grid to stay readable."] };

  const rALU = /^(ADD|SUB)\s+x(\d{1,2})\s*,\s*x(\d{1,2})\s*,\s*x(\d{1,2})$/i;
  const rADDI = /^ADDI\s+x(\d{1,2})\s*,\s*x(\d{1,2})\s*,\s*(-?\d+)$/i;
  const rLW = /^LW\s+x(\d{1,2})\s*,\s*(-?\d+)\s*\(\s*x(\d{1,2})\s*\)$/i;
  const rSW = /^SW\s+x(\d{1,2})\s*,\s*(-?\d+)\s*\(\s*x(\d{1,2})\s*\)$/i;
  const rBEQ = /^BEQ\s+x(\d{1,2})\s*,\s*x(\d{1,2})\s*,\s*(\d{1,2})$/i;

  const errors = [];
  const reg = (n, lineNo) => {
    const v = parseInt(n, 10);
    if (v < 0 || v >= REG_COUNT) errors.push(`Line ${lineNo}: x${v} out of range — registers are x0-x${REG_COUNT - 1}.`);
    return v;
  };

  const program = lines.map((line, i) => {
    const lineNo = i + 1;
    let m;
    if ((m = line.match(rALU))) {
      return { text: line, type: "R", op: m[1].toLowerCase(), rd: reg(m[2], lineNo), rs1: reg(m[3], lineNo), rs2: reg(m[4], lineNo) };
    }
    if ((m = line.match(rADDI))) {
      return { text: line, type: "I", rd: reg(m[1], lineNo), rs1: reg(m[2], lineNo), rs2: null, val: parseInt(m[3], 10) };
    }
    if ((m = line.match(rLW))) {
      return { text: line, type: "LOAD", rd: reg(m[1], lineNo), rs1: reg(m[3], lineNo), rs2: null, offset: parseInt(m[2], 10) };
    }
    if ((m = line.match(rSW))) {
      return { text: line, type: "STORE", rd: null, rs1: reg(m[3], lineNo), rs2: reg(m[1], lineNo), offset: parseInt(m[2], 10) };
    }
    if ((m = line.match(rBEQ))) {
      return { text: line, type: "BRANCH", rd: null, rs1: reg(m[1], lineNo), rs2: reg(m[2], lineNo), target: parseInt(m[3], 10) };
    }
    errors.push(`Line ${lineNo}: can't parse "${line}". Supported: ADDI xd,xs1,imm · ADD/SUB xd,xs1,xs2 · LW xd,off(xs1) · SW xs2,off(xs1) · BEQ xs1,xs2,targetIndex`);
    return null;
  });

  program.forEach((instr, i) => {
    if (instr && instr.type === "BRANCH" && (instr.target < 0 || instr.target >= program.length)) {
      errors.push(`Line ${i + 1}: branch target ${instr.target} is out of range (program has ${program.length} lines, indices 0-${program.length - 1}).`);
    }
  });

  if (errors.length) return { errors };
  return { program };
}

// ---------- Module 1 — pipeline core state ----------
function initialState(programKey, mem) {
  return {
    programKey,
    pipe: { IF: null, ID: null, EX: null, MEM: null, WB: null },
    regs: new Array(REG_COUNT).fill(0),
    mem: mem.slice(),
    fetchPtr: 0,
    cycle: 0,
    retired: 0,
    stalls: 0,
    fwds: 0,
    flushes: 0,
    finished: false,
    lastWriteReg: null,
    lastMemWrite: null,
    cpiHistory: [],
  };
}

// Module 2 — hazard detection & forwarding unit.
// Looks at whatever instruction is in ID and decides: stall, forward, or proceed.
function computeHazard(pipe) {
  const idInstr = pipe.ID;
  if (!idInstr) return { stall: false, forward: false };
  const need = [idInstr.rs1, idInstr.rs2].filter((r) => r !== null && r !== undefined);
  if (need.length === 0) return { stall: false, forward: false };

  const exI = pipe.EX;
  const memI = pipe.MEM;

  // Load-use hazard: producer in EX is a LOAD and its result isn't ready yet.
  if (exI && exI.type === "LOAD" && need.includes(exI.rd)) {
    return { stall: true, forward: false, reg: exI.rd, producer: exI.text };
  }
  // Forwarding: producer in EX (EX/MEM latch) or MEM (MEM/WB latch).
  if (exI && exI.rd !== null && exI.rd !== undefined && need.includes(exI.rd)) {
    return { stall: false, forward: true, reg: exI.rd, from: "EX/MEM", producer: exI.text, consumer: idInstr.text };
  }
  if (memI && memI.rd !== null && memI.rd !== undefined && need.includes(memI.rd)) {
    return { stall: false, forward: true, reg: memI.rd, from: "MEM/WB", producer: memI.text, consumer: idInstr.text };
  }
  return { stall: false, forward: false };
}

function memIndex(addr, memLen) {
  return Math.abs(Math.floor(addr / 4)) % memLen;
}

// Module 1 — advances the pipeline datapath by exactly one clock cycle.
// `program` is the full instruction array the frontend got back at reset
// and resends unchanged with every step — the backend stays stateless.
function doStep(prevState, program) {
  const s = JSON.parse(JSON.stringify(prevState)); // treat state as immutable in, fresh out
  if (s.finished) {
    return { state: s, event: { type: "finished" }, log: "Already finished — press Reset to run again." };
  }
  if (!Array.isArray(s.mem)) s.mem = defaultMem();
  if (!Array.isArray(s.cpiHistory)) s.cpiHistory = [];

  s.cycle++;
  const hz = computeHazard(s.pipe);
  let eventType = "normal";
  let branchInfo = null;

  if (hz.stall) {
    s.stalls++;
    eventType = "stall";
    s.pipe.WB = s.pipe.MEM;
    s.pipe.MEM = s.pipe.EX;
    s.pipe.EX = null; // bubble
    // IF and ID intentionally do not move this cycle
  } else {
    if (hz.forward) {
      s.fwds++;
      eventType = "forward";
    }
    s.pipe.WB = s.pipe.MEM;
    s.pipe.MEM = s.pipe.EX;
    s.pipe.EX = s.pipe.ID;
    s.pipe.ID = s.pipe.IF;
    s.pipe.IF = s.fetchPtr < program.length ? { ...program[s.fetchPtr], idx: s.fetchPtr } : null;
    if (s.pipe.IF) s.fetchPtr++;

    // Module 2b — control hazard resolution. The branch we just moved into
    // EX is resolved now; if taken, the two wrong-path fetches already sitting
    // in ID and IF must be squashed and fetch redirected to the target.
    if (s.pipe.EX && s.pipe.EX.type === "BRANCH") {
      const taken = (s.regs[s.pipe.EX.rs1] || 0) === (s.regs[s.pipe.EX.rs2] || 0);
      if (taken) {
        branchInfo = { taken: true, target: s.pipe.EX.target, text: s.pipe.EX.text, squashed: [s.pipe.ID, s.pipe.IF].filter(Boolean).map((i) => ({ idx: i.idx, text: i.text })) };
        s.pipe.ID = null;
        s.pipe.IF = null;
        s.fetchPtr = s.pipe.EX.target;
        s.flushes++;
        eventType = "flush";
      } else {
        branchInfo = { taken: false, text: s.pipe.EX.text };
      }
    }
  }

  // Writeback + memory access
  let log;
  s.lastMemWrite = null;
  if (s.pipe.WB) {
    s.retired++;
    const wb = s.pipe.WB;
    let result;
    if (wb.type === "I") result = wb.val;
    else if (wb.type === "R") result = wb.op === "sub" ? (s.regs[wb.rs1] || 0) - (s.regs[wb.rs2] || 0) : (s.regs[wb.rs1] || 0) + (s.regs[wb.rs2] || 0);
    else if (wb.type === "LOAD") {
      const addr = (s.regs[wb.rs1] || 0) + (wb.offset || 0);
      result = s.mem[memIndex(addr, s.mem.length)];
    } else if (wb.type === "STORE") {
      const addr = (s.regs[wb.rs1] || 0) + (wb.offset || 0);
      const idx = memIndex(addr, s.mem.length);
      s.mem[idx] = s.regs[wb.rs2] || 0;
      s.lastMemWrite = idx;
    }
    if (wb.rd !== null && wb.rd !== undefined && wb.rd !== 0) {
      s.regs[wb.rd] = result;
      s.lastWriteReg = wb.rd;
    } else {
      s.lastWriteReg = null;
    }
  } else {
    s.lastWriteReg = null;
  }

  if (eventType === "stall") {
    log = `Cycle ${s.cycle}: load-use hazard on x${hz.reg} — "${hz.producer}" hasn't finished MEM yet, so ID stalls 1 cycle and a bubble enters EX.`;
  } else if (eventType === "forward") {
    log = `Cycle ${s.cycle}: forwarding x${hz.reg} from ${hz.from} latch ("${hz.producer}") straight into the ALU for "${hz.consumer}" — no stall needed.`;
  } else if (eventType === "flush") {
    log = `Cycle ${s.cycle}: branch "${branchInfo.text}" taken in EX — flushing ${branchInfo.squashed.length} wrong-path instruction(s) (${branchInfo.squashed.map((i) => i.text).join(", ")}), refetching from index ${branchInfo.target}.`;
  } else if (branchInfo && branchInfo.taken === false) {
    log = `Cycle ${s.cycle}: branch "${branchInfo.text}" resolved not-taken in EX — no flush needed.`;
  } else {
    log = `Cycle ${s.cycle}: no hazard — pipeline advances normally.`;
  }
  if (s.pipe.WB) {
    log += ` "${s.pipe.WB.text}" retired (WB)${s.pipe.WB.type === "STORE" ? ` — mem[${s.lastMemWrite}] updated` : ""}.`;
  }

  const allEmpty = STAGES.every((st) => !s.pipe[st]);
  if (allEmpty && s.fetchPtr >= program.length) {
    s.finished = true;
    log += ` Done — ${s.retired} instructions retired in ${s.cycle} cycles (CPI ${(s.cycle / s.retired).toFixed(2)}).`;
  } else if (s.cycle >= 300) {
    // Safety valve — a custom program with a backward branch (e.g. BEQ x1,x1,0)
    // can loop forever. Cap it so the demo can't hang.
    s.finished = true;
    log += ` Stopped — hit the 300-cycle safety cap (this program likely has an infinite branch loop).`;
  }

  s.cpiHistory.push(s.retired > 0 ? +(s.cycle / s.retired).toFixed(3) : 0);
  if (s.cpiHistory.length > 200) s.cpiHistory.shift();

  return {
    state: s,
    event: { type: eventType, reg: hz.reg ?? null, from: hz.from ?? null, branch: branchInfo },
    log,
  };
}

exports.handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers, body: "" };
  }
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Use POST" }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch (e) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Invalid JSON body" }) };
  }

  if (body.action === "programs") {
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        programs: Object.entries(PROGRAMS).map(([key, p]) => ({ key, label: p.label, blurb: p.blurb })),
      }),
    };
  }

  if (body.action === "reset") {
    const key = body.program || "hazard";
    let program;
    if (key === "custom") {
      const asm = assemble(body.customText);
      if (asm.errors) {
        return { statusCode: 200, headers, body: JSON.stringify({ error: "assemble", errors: asm.errors }) };
      }
      program = asm.program;
    } else {
      const def = PROGRAMS[key] || PROGRAMS.hazard;
      program = def.program;
    }
    const mem = defaultMem();
    const state = initialState(key, mem);
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        state,
        event: null,
        log: `Program loaded — ${program.length} instruction(s) queued.`,
        program: program.map((p) => p.text),
        programData: program,
        programKey: key,
      }),
    };
  }

  if (body.action === "step") {
    if (!body.state) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing state" }) };
    }
    if (!Array.isArray(body.program) || body.program.length === 0) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: "Missing program" }) };
    }
    const result = doStep(body.state, body.program);
    return { statusCode: 200, headers, body: JSON.stringify(result) };
  }

  return { statusCode: 400, headers, body: JSON.stringify({ error: "Unknown action — use 'reset', 'step', or 'programs'" }) };
};

// Exposed for local testing (node) — Netlify only calls exports.handler.
exports._internal = { PROGRAMS, assemble, doStep, initialState, computeHazard, defaultMem };
