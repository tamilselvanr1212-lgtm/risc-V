# RV32I Pipeline Visualizer — Frontend + Backend (Netlify)

Split version of the pipeline simulator: a static **frontend** that only renders, and a **backend** (Netlify Function) that owns all the pipeline/hazard logic. This mirrors the real architecture — the FPGA is the source of truth, the browser just displays it.

```
riscv-pipeline/
├── netlify.toml                 ← tells Netlify where each half lives
├── package.json
├── frontend/                    ← Module 3 (browser half) — deployed as the site
│   ├── index.html
│   ├── style.css
│   └── app.js                   ← fetch() calls to the backend, then renders the response
└── netlify/
    └── functions/
        └── step.js              ← Module 1 + Module 2 (+ a small Module 4 assembler)
```

## What's new — Module Dashboard

The UI is now a **tabbed dashboard**, one tab per module, so each part of the system can be explained and demoed on its own instead of everything living in one long page:

- **Overview** — architecture diagram, all 4 module cards, "what happens in one cycle" walkthrough
- **Module 1 · Pipeline Core** — the 5-stage datapath explained, the exact state shape it owns, and a **live snapshot** mirroring whatever's currently running in Module 3
- **Module 2 · Hazard & Forwarding Unit** — the 4 possible decisions (proceed/forward/stall/flush) explained side by side, the simplified decision logic, and a **live status badge** driven by the real event from the last cycle stepped
- **Module 3 · Live Simulator** — the full interactive experience: program picker, step/back/run/autoplay, stage row, cycle × instruction grid, registers, memory, stats, CPI sparkline
- **Module 4 · Assembler** — the custom-program editor and instruction set reference on its own tab; assembling a program auto-switches to Module 3 with it loaded
- **Results & Analytics** — a "Run Full Comparison" button that runs all 4 built-in programs against the **live backend**, start to finish, and charts the actual CPI and stall/forward/flush breakdown it measured — SVG bar charts drawn from real numbers, not hardcoded ones

Modules 1 and 2's tabs are read-only explainers wired to the same `current`/`lastEvent` state driving Module 3 — step in the Simulator tab, then flip to Module 1 or 2 and watch their live snapshot update.

## Previous release notes

**Backend**
- 4 built-in demo programs (Load-Use Hazard, Forwarding Chain, Control Hazard/Branch, No-Hazard Baseline) plus a **custom program mode** with a small assembler (`ADDI`, `ADD`/`SUB`, `LW`, `SW`, `BEQ`)
- Real 16-word data memory — `LW`/`SW` actually read and write it now, instead of a hardcoded placeholder
- Branch instructions (`BEQ`) with correct 2-cycle flush/squash when taken, resolved in EX
- 16 registers (`x0`–`x15`), with `x0` correctly hardwired to zero
- A 300-cycle safety cap so a custom program with a backward branch can't hang the demo

**Frontend**
- Step Back (rewinds using a client-side snapshot stack — no extra backend calls)
- Run to End (steps automatically until the program finishes)
- Autoplay speed slider
- Keyboard shortcuts (active on the Simulator tab): <kbd>Space</kbd> step, <kbd>B</kbd> back, <kbd>P</kbd> play/pause, <kbd>R</kbd> reset
- Data memory panel with "just written" highlighting
- Flush/squash visualization: red stage boxes, a red ✕ cell in the cycle grid, a red Module 2 badge
- CSV export of the cycle × instruction trace and stats
- Light/dark theme toggle (persisted in `localStorage`)
- Progress bar and a CPI-over-time sparkline

## How the split works

| | Frontend (`frontend/`) | Backend (`netlify/functions/step.js`) |
|---|---|---|
| Runs | In the browser | As a Netlify serverless function |
| Owns | Rendering, buttons, the cycle×instruction diagram, module status strip | The RV32I program, pipeline shift logic, hazard detection & forwarding, register writeback |
| Knows about hazards? | No — it only reads `event.type` (`"stall"` / `"forward"` / `"normal"`) from the API response | Yes — this **is** the hazard detection & forwarding unit (Module 2) |

Every click of **Step** does:
```
frontend  --POST { action:"step", state:<current>, program:<full program> }-->  /.netlify/functions/step
frontend  <--{ state, event, log } (JSON)-------------------------------------  backend
frontend renders the returned state
```
The backend is **stateless** — it doesn't remember anything between calls. The frontend sends the whole current pipeline state *and* the active program (returned once at reset, resent unchanged on every step) with every request, and the function returns the next state. This is intentional: serverless functions don't persist memory between invocations, so everything has to travel with the request — including the program itself now that it's no longer a single hardcoded constant (this is also what makes the custom-assembled programs work without the backend needing a database).

`action:"reset"` accepts `{ program: "hazard" | "forward" | "branch" | "noHazard" | "custom", customText?: "..." }` and returns the program both as display text and as the full instruction objects the frontend must resend on every step. `action:"programs"` returns the list of built-in programs with their labels/blurbs for the dropdown.

## Deploying to Netlify

### Option A — Drag-and-drop (fastest, good for a quick demo link)
Netlify Drop only publishes static files, so functions need the CLI or Git method below if you want the backend included. For a **frontend-only, no-hazard-computed-live** preview:
1. Go to [app.netlify.com/drop](https://app.netlify.com/drop)
2. Drag the `frontend` folder in
3. You get a live URL — but Step/Reset will fail without the function, since `app.js` calls `/.netlify/functions/step`. Use Option B or C for the full working app.

### Option B — Netlify CLI (recommended, deploys both halves)
```bash
npm install -g netlify-cli
cd riscv-pipeline
netlify login
netlify init          # choose "Create & configure a new site"
netlify deploy --prod # reads netlify.toml, deploys frontend/ + the function together
```
Netlify will print your live URL, e.g. `https://your-site-name.netlify.app`.

### Option C — Git-connected deploy (best for ongoing edits)
1. Push this folder to a GitHub repo.
2. In the Netlify dashboard: **Add new site → Import an existing project → GitHub** → pick the repo.
3. Netlify auto-detects `netlify.toml` — build command can stay empty, publish directory `frontend`, functions directory `netlify/functions`. Deploy.
4. Every future `git push` redeploys both halves automatically.

## Local development
```bash
npm install -g netlify-cli   # once
cd riscv-pipeline
netlify dev                  # serves frontend + function together, usually on localhost:8888
```
Opening `frontend/index.html` directly (double-click) will **not** work anymore — the hazard logic now lives server-side, so a real HTTP server (`netlify dev` or the deployed site) is required.

## Demoing the modules through this deployment

- **Module 1 (Pipeline Core)** — the `MODULE 1` badge lights up cyan and the stage boxes fill as you Step; this state literally comes from the backend function's `pipe` shift logic in `doStep()`.
- **Module 2 (Hazard & Forwarding Unit)** — the `MODULE 2` badge flashes amber (stall), green (forward), or red (flush) exactly when `step.js`'s `computeHazard()` or the branch-resolution block fires; open your browser's Network tab and show the judges the raw JSON response — that response *is* the hazard unit's decision, made over HTTP instead of over a hardware bus.
- **Module 3 (Web Visualizer)** — the whole app, frontend and backend together, is Module 3. The fact that it's two deployed pieces talking over an API is itself a talking point: it shows the same client/server separation used in the rest of this project portfolio.
- **Module 4 (Assembler)** — pick "Custom" in the program dropdown and write a few lines of RV32I-style assembly; `assemble()` in `step.js` parses and validates it server-side before the pipeline core will run it, same separation-of-concerns idea applied one layer earlier.

## Custom program syntax

```
ADDI xd, xs1, imm       # xd = xs1 + imm
ADD  xd, xs1, xs2       # xd = xs1 + xs2
SUB  xd, xs1, xs2       # xd = xs1 - xs2
LW   xd, offset(xs1)    # xd = mem[xs1 + offset]
SW   xs2, offset(xs1)   # mem[xs1 + offset] = xs2
BEQ  xs1, xs2, target   # if xs1 == xs2, jump to instruction index `target`
```
Registers are `x0`–`x15` (`x0` is always 0). Programs are capped at 12 lines to keep the cycle × instruction grid readable, and at 300 cycles so a backward branch that's always taken (e.g. `BEQ x1,x1,0`) can't hang the page.
