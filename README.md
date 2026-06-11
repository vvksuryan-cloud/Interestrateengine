# Interest Rate Engine — Simulator & Rules Workbench

A static, dependency-free web application that turns the consolidated **Interest Rate
Management Engine** master document and Excel workbook into an interactive simulator:
eight live calculators, rule-by-rule traceability, scenario management, exports and a
printable report — deployable to Netlify by drag-and-drop.

Business rules are sourced 1:1 from:

- `Interest_Rate_Engine_Master.docx` (v2.0 consolidated master, Parts I–VIII)
- `Interest_Rate_Engine_Workbook.xlsx` (live calculator tabs 02–10)

No rules are invented. Where the source leaves a decision open (Master §39), the app
raises an **"Assumption required"** flag instead of guessing.

---

## Deploy to Netlify (drag-and-drop)

1. Sign in at https://app.netlify.com
2. Go to **Sites** (or **Deploys** → "Drag and drop your site folder").
3. Drag **this entire folder** (the one containing `index.html`) onto the drop zone.
   Dragging the `.zip` also works.
4. Netlify publishes immediately and gives you a `*.netlify.app` URL.

There is **no build step** — this is plain HTML/CSS/JS.

### Verify the deployment

- The Overview page loads with the navy hero and "Launch simulator" button.
- Open **Simulator** → values recalculate as you type (e.g. Day-count shows
  483.33 / 476.71 / 475.41 with the default inputs).
- Save a scenario, refresh the page → it persists (localStorage).
- Open the browser console → no errors.
- Resize to phone width → bottom navigation appears.

## Test locally

Just open `index.html` in any modern browser (double-click it). Everything works from
the `file://` protocol — no server needed. Optionally:

```bash
npx serve .        # or: python3 -m http.server
```

## File structure

```
/index.html      Semantic shell: sidebar, bottom nav, view containers
/styles.css      Design system: tokens, components, dark mode, print, a11y
/app.js          IRME  — pure rules engine (rules registry + 8 calculators)
                 App   — UI layer (state, rendering, scenarios, exports)
/assets/
  favicon.svg
/netlify.toml    SPA-safe redirect + security headers
/README.md       This file
```

## The calculators

| Calculator | Source | What it shows |
|---|---|---|
| Day-count | Workbook 02 · Master §5 | Act/360 vs Act/365 vs Act/Act; the 365/360 uplift lever |
| Simple vs compound | Workbook 03 · Master §4 | Nominal vs EAR across compounding frequencies |
| Managed fixed | Workbook 04 · Master §7 | Administered-rate revision splitting accrual at the effective date |
| Floating / RFR | Workbook 05 · Master §8/§12/§14 | Benchmark + signed margin with floor/cap; compounded-in-arrears build |
| Tiered vs banded | Workbook 06 · Master §9–11 | Whole-balance vs progressive — side by side with the difference |
| Lending | Workbook 08 · Master §17 | Overdraft authorised/excess split; revolver drawn + commitment + arrangement fees |
| Notional pooling | Workbook 09 · Master §18/§36 | Standalone vs pooled economics and the improvement the bank prices |
| Relationship P&L | Workbook 10 · Master §33/§38 | Six legs netting to monthly net interest & fee income |

## Customising the business rules

All rules live in **one place**: the `RULES` registry and `CALCS` array at the top of
`app.js` (the `IRME` module). Each calculator declares its `fields` (which drive form
rendering and validation) and a pure `compute()` returning headline figures, breakdown
rows, a rule trace, warnings and assumption flags. Change a formula there and the
form, results, trace, report and exports all follow automatically.

The engine half of `app.js` has no DOM dependencies and can be tested in Node:

```bash
node -e "const vm=require('vm'),fs=require('fs');const s={console};vm.createContext(s);
vm.runInContext(fs.readFileSync('app.js','utf8')+';globalThis.X=IRME;',s);
console.log(s.X.runCalc('daycount',{principal:'100000',ratePct:'6',days:'29',yearDays:'366'}).output.headline);"
```

## Privacy

Scenarios and the theme preference are stored only in the browser's `localStorage`
(`irme.scenarios.v1`, `irme.theme`). Nothing is transmitted anywhere. "Clear all local
data" in Scenarios wipes it.

## Known limitations

- **30/360** day-count is documented in the master (§5) but requires date-based month
  logic; the simulator implements the three day-based conventions of Workbook 02.
- **Net-negative pools**: the source defines pooled economics only for a net-positive
  pool; the app flags the negative case rather than inventing treatment (Master §39.4).
- RFR **lookback / lockout / observation-shift** conventions are described but not
  parameterised in the source; the compounded-in-arrears core is implemented and the
  conventions are cited in the trace.
- This is a simulator of documented rules, not a system of record.
