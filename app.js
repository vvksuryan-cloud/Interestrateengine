"use strict";
/* ============================================================================
   INTEREST RATE ENGINE — Simulator & Rules Workbench
   ----------------------------------------------------------------------------
   Business rules are sourced 1:1 from:
     • Interest_Rate_Engine_Master.docx (v2.0 consolidated master, Parts I–VIII)
     • Interest_Rate_Engine_Workbook.xlsx (live calculator tabs 02–10)
   No rules are invented. Where the source leaves a decision open (Master §39),
   the engine raises an "Assumption required" flag instead of guessing.

   Structure:
     IRME  — pure, framework-free rules engine (testable in Node, no DOM)
     App   — browser UI shell (only runs when `document` exists)
   ============================================================================ */

const IRME = (() => {

  /* ------------------------------ formatting ------------------------------ */
  const fmtMoney = (v, dp = 2) => {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    const neg = v < 0;
    const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
    return neg ? `(${s})` : s;
  };
  const fmtPct = (v, dp = 3) =>
    (v === null || v === undefined || Number.isNaN(v)) ? "—" : (v * 100).toFixed(dp) + "%";
  const fmtFactor = (v, dp = 8) =>
    (v === null || v === undefined || Number.isNaN(v)) ? "—" : v.toFixed(dp);
  const round2 = (v) => Math.round(v * 100) / 100;

  /* ------------------------------------------------------------------------
     CENTRAL RULES REGISTRY
     One entry per business rule. `formula` is the canonical statement from
     Master Appendix A / the workbook; `source` cites where it comes from.
     Every trace step in the UI references a rule id from this registry,
     giving requirement → code traceability.
  ------------------------------------------------------------------------- */
  const RULES = {
    SIMPLE_INTEREST: {
      name: "Simple interest",
      formula: "I = P × r × days / basis",
      source: "Master §4, Appendix A; Workbook 02–04, 08–10",
      explain: "Interest accrues on principal only, scaled by the day-count year fraction."
    },
    DAY_COUNT: {
      name: "Day-count year fraction",
      formula: "t = days / basis  (basis ∈ {360, 365, actual days in year})",
      source: "Master §5; Workbook 02",
      explain: "The same balance and rate produce different interest purely from the basis. A rate must never be stored without its day-count."
    },
    ACT360_UPLIFT: {
      name: "Act/360 uplift vs Act/365",
      formula: "uplift factor = 365 / 360 = 1.013889",
      source: "Master §5 callout, Appendix A; Workbook 02",
      explain: "Act/360 yields 1.3889% more interest than Act/365 for the same nominal rate — a structural revenue lever."
    },
    COMPOUND_INTEREST: {
      name: "Compound interest",
      formula: "I = P × [(1 + r/n)^(n·t) − 1]",
      source: "Master §4, Appendix A; Workbook 03",
      explain: "Previously accrued interest is capitalised at frequency n and itself earns interest."
    },
    EAR: {
      name: "Effective annual rate",
      formula: "EAR = (1 + r/n)^n − 1",
      source: "Master §4, Appendix A; Workbook 03",
      explain: "The nominal rate restated as the true annual yield given compounding frequency n."
    },
    SEGMENTED_ACCRUAL: {
      name: "Effective-dated segment accrual",
      formula: "I = Σ segments [ P × r_i × days_i / basis ]",
      source: "Master §7; Workbook 04",
      explain: "A managed (administered) rate revision closes one rate version and opens the next; accrual splits at the effective date — never overwrite."
    },
    SIGNED_MARGIN: {
      name: "Signed margin over benchmark",
      formula: "customer rate = benchmark + signed spread (+loan / −deposit)",
      source: "Master §8, §12; Workbook 05, 07",
      explain: "One kernel serves both sides: margin is added for lending and deducted for deposits."
    },
    BOUNDS_CLAMP: {
      name: "Floor / cap / collar",
      formula: "all-in rate = clamp(benchmark + margin, floor, cap)",
      source: "Master §14, Appendix A",
      explain: "The resolved rate is bounded: never below the floor, never above the cap."
    },
    RFR_COMPOUND: {
      name: "RFR compounded in arrears",
      formula: "period rate = (Π days [1 + RFR_d × n_d/basis] − 1); annualised × basis/D",
      source: "Master §8; Workbook 05",
      explain: "Daily overnight RFR fixings are geometrically compounded across the period; the rate is only fully known near period end."
    },
    TIERED: {
      name: "Tiered (whole-balance) rate",
      formula: "I = Balance × rate(tier containing Balance) × days/basis",
      source: "Master §9, §11; Workbook 06",
      explain: "The single rate of the tier the balance lands in applies to the entire balance — a step function with a re-pricing cliff at each threshold."
    },
    BANDED: {
      name: "Banded (progressive) rate",
      formula: "I = Σ bands [ slice_i × rate_i ] × days/basis",
      source: "Master §10, §11; Workbook 06",
      explain: "Each band's rate applies only to the slice of balance inside that band — like progressive tax brackets. A distinct algorithm from tiered."
    },
    BLENDED_RATE: {
      name: "Blended effective rate",
      formula: "blended = total interest / balance × basis / days",
      source: "Master §10; Workbook 06",
      explain: "The single annualised rate that would produce the same interest as the progressive band build-up."
    },
    OD_SPLIT: {
      name: "Overdraft authorised / excess split",
      formula: "I = min(peak, limit)×r_auth×t + max(0, peak−limit)×r_excess×t",
      source: "Master §17; Workbook 08",
      explain: "The authorised slice prices at the facility rate; everything above the limit prices at the punitive excess rate — the primary deterrent-and-revenue mechanism."
    },
    COMMITMENT_FEE: {
      name: "Commitment fee on undrawn",
      formula: "fee = (commitment − drawn) × fee rate × days/basis",
      source: "Master §17, Appendix A; Workbook 08",
      explain: "The bank earns on capacity it reserves even when nothing is drawn — a LOC is not just a bigger overdraft."
    },
    ARRANGEMENT_FEE: {
      name: "Arrangement fee (one-time)",
      formula: "fee = commitment × bps / 10,000  (recognised separately at close)",
      source: "Master §17, §35",
      explain: "A one-time upfront fee on the full commitment, recognised at close — separate from running interest."
    },
    POOL_OFFSET: {
      name: "Notional pooling offset benefit",
      formula: "improvement = pooled net interest − standalone net interest",
      source: "Master §36; Workbook 09",
      explain: "Offsetting debit and credit balances removes the debit-rate cost on the overlap; the bank prices a fee + benefit-share against this value."
    },
    NII: {
      name: "Net interest & fee income",
      formula: "NII = Σ legs (lending & fees positive, deposit interest negative)",
      source: "Master §33, §38; Workbook 10",
      explain: "The relationship P&L: every leg accrues under its own structure, day-count and margin direction, then nets into one figure."
    }
  };

  /* ------------------------------ validation ------------------------------ */
  // Field-level validation. Percent fields are entered as percentages
  // (e.g. "5" = 5%) and converted to decimals inside compute functions.
  function parseNum(raw) {
    if (raw === null || raw === undefined) return NaN;
    const s = String(raw).replace(/,/g, "").trim();
    if (s === "") return NaN;
    return Number(s);
  }

  function validateField(def, raw) {
    const s = String(raw ?? "").trim();
    if (def.required && s === "") return "Required input.";
    if (s === "") return null; // optional + empty is fine
    const n = parseNum(s);
    if (Number.isNaN(n)) return "Enter a number.";
    if (def.type === "int" && !Number.isInteger(n)) return "Enter a whole number.";
    if (def.min !== undefined && n < def.min) return `Must be at least ${def.min}.`;
    if (def.max !== undefined && n > def.max) return `Must be at most ${def.max}.`;
    if (def.noNeg && n < 0) return "Negative values are not allowed here.";
    return null;
  }

  /* ------------------------------------------------------------------------
     CALCULATORS
     Each calculator = { id, title, tagline, sourceTab, fields[], crossValidate?,
                         compute(values) → { headline[], rows?, trace[],
                                             warnings[], assumptions[], bars? } }
     `fields` drive form rendering + validation.
     Defaults are the workbook's documented illustrative placeholders
     (explicitly labelled as such — Master end-note).
  ------------------------------------------------------------------------- */

  // shared field fragments
  const F = {
    days:  (def = 30)  => ({ key: "days",  label: "Days in period", type: "int", required: true, min: 1, default: def, affix: "days", tip: "Actual calendar days being accrued." }),
    basis: (def = 365) => ({ key: "basis", label: "Day-count basis", type: "select", required: true, default: String(def),
      options: [["360", "Actual/360"], ["365", "Actual/365 (Fixed)"]],
      tip: "Denominator of the year fraction. Act/360 is the bank-favourable money-market default; Act/365F is common for GBP/CAD." })
  };

  const CALCS = [

    /* ============ 1 · DAY-COUNT ============ */
    {
      id: "daycount",
      title: "Day-count",
      tagline: "Same balance, same rate — three different answers. The basis is a revenue lever, not a formatting detail.",
      sourceTab: "Workbook 02 · Master §5",
      fields: [
        { key: "principal", label: "Principal / balance", type: "money", required: true, noNeg: true, default: 100000, affix: "$", tip: "The balance interest is computed on (available balance by default in the engine)." },
        { key: "ratePct", label: "Annual nominal rate", type: "pct", required: true, default: 6, affix: "%", tip: "Stated annual rate, before the day-count basis is applied." },
        { key: "days", label: "Actual days in period", type: "int", required: true, min: 1, default: 29, affix: "days", tip: "E.g. 29 for a leap-year February." },
        { key: "yearDays", label: "Days in year (Act/Act)", type: "select", required: true, default: "366", options: [["365", "365 (non-leap)"], ["366", "366 (leap year)"]], tip: "Actual/Actual denominator. ISDA variant assumed — see Methodology for the open decision on sub-variants." }
      ],
      compute(v) {
        const P = v.principal, r = v.ratePct / 100, d = v.days, Y = Number(v.yearDays);
        const bases = [["Actual/360", 360], ["Actual/365 (Fixed)", 365], ["Actual/Actual", Y]];
        const rows = bases.map(([name, b]) => ({ k: name, v: fmtMoney(P * r * d / b), raw: P * r * d / b, sub: `${fmtMoney(P)} × ${fmtPct(r, 2)} × ${d}/${b}` }));
        const i360 = P * r * d / 360, i365 = P * r * d / 365;
        const trace = rows.map(rr => ({
          rule: "DAY_COUNT", substitution: `I = ${rr.sub}`, result: rr.v,
          explain: `Year fraction ${d}/${rr.sub.split("/").pop()} applied under ${rr.k}.`
        }));
        trace.push({
          rule: "ACT360_UPLIFT",
          substitution: `factor = 365/360 = ${fmtFactor(365 / 360, 6)};  extra = ${fmtMoney(i360)} − ${fmtMoney(i365)}`,
          result: fmtMoney(i360 - i365),
          explain: "On a $100M book at 6%, this convention alone is worth ≈ $83,333/yr (Master §5 callout)."
        });
        return {
          headline: [
            { label: "Interest — Actual/360", value: fmtMoney(i360), tone: "copper", note: "Bank-favourable money-market default" },
            { label: "Act/360 uplift over Act/365", value: fmtMoney(i360 - i365), tone: "copper", note: "Uplift factor 365/360 = 1.013889" }
          ],
          rows, trace, warnings: [], assumptions: [
            "Actual/Actual is computed with a user-selected year length; whether the engine supports ISDA-only or broader sub-variants is an open design decision (Master §39.2)."
          ],
          bars: rows.map((rr, i) => ({ label: rr.k, value: rr.raw, fmt: fmtMoney(rr.raw), tone: i === 0 ? "copper" : "" }))
        };
      }
    },

    /* ============ 2 · SIMPLE vs COMPOUND ============ */
    {
      id: "simplecompound",
      title: "Simple vs compound",
      tagline: "Nominal rate vs effective annual rate. Accrual, capitalisation and application are three separate fields — never one flag.",
      sourceTab: "Workbook 03 · Master §4",
      fields: [
        { key: "principal", label: "Principal", type: "money", required: true, noNeg: true, default: 1000000, affix: "$" },
        { key: "ratePct", label: "Annual nominal rate", type: "pct", required: true, default: 5, affix: "%" },
        F.days(365),
        F.basis(365)
      ],
      compute(v) {
        const P = v.principal, r = v.ratePct / 100, d = v.days, b = Number(v.basis);
        const t = d / b;
        const simple = P * r * t;
        const comp = [["Quarterly", 4], ["Monthly", 12], ["Daily", 365]].map(([nm, n]) => {
          const I = P * (Math.pow(1 + r / n, n * t) - 1);
          const ear = Math.pow(1 + r / n, n) - 1;
          return { nm, n, I, ear };
        });
        const rows = [
          { k: "Simple", v: fmtMoney(simple), raw: simple, extra: fmtPct(r) },
          ...comp.map(c => ({ k: `Compound — ${c.nm.toLowerCase()} (n=${c.n})`, v: fmtMoney(c.I), raw: c.I, extra: fmtPct(c.ear) }))
        ];
        const trace = [
          { rule: "SIMPLE_INTEREST", substitution: `I = ${fmtMoney(P)} × ${fmtPct(r, 2)} × ${d}/${b}`, result: fmtMoney(simple), explain: "Interest on principal only." },
          ...comp.map(c => ({
            rule: "COMPOUND_INTEREST",
            substitution: `I = ${fmtMoney(P)} × [(1 + ${fmtPct(r, 2)}/${c.n})^(${c.n}×${d}/${b}) − 1]`,
            result: fmtMoney(c.I),
            explain: `${c.nm} capitalisation: accrued interest joins principal ${c.n}×/yr.`
          })),
          { rule: "EAR", substitution: `EAR(daily) = (1 + ${fmtPct(r, 2)}/365)^365 − 1`, result: fmtPct(comp[2].ear), explain: "Store the nominal rate AND the EAR — compounding frequency is a negotiated commercial term." }
        ];
        return {
          headline: [
            { label: "Simple interest", value: fmtMoney(simple) },
            { label: "Daily-compound interest", value: fmtMoney(comp[2].I), note: `EAR ${fmtPct(comp[2].ear)} vs nominal ${fmtPct(r, 2)}` }
          ],
          rows: rows.map(rr => ({ k: rr.k, v: rr.v + "   ·   EAR " + rr.extra })),
          trace, warnings: [], assumptions: [],
          bars: rows.map(rr => ({ label: rr.k.replace("Compound — ", ""), value: rr.raw, fmt: fmtMoney(rr.raw) }))
        };
      }
    },

    /* ============ 3 · MANAGED FIXED ============ */
    {
      id: "managedfixed",
      title: "Managed fixed",
      tagline: "An administered reviewable rate: revision closes one rate version and opens the next, splitting accrual at the effective date.",
      sourceTab: "Workbook 04 · Master §7",
      fields: [
        { key: "principal", label: "Principal / balance", type: "money", required: true, noNeg: true, default: 5000000, affix: "$" },
        F.basis(365),
        { key: "r1Pct", label: "Segment 1 rate (opening)", type: "pct", required: true, default: 3.5, affix: "%", tip: "Rate captured at account opening from the administered base-rate table." },
        { key: "d1", label: "Segment 1 days", type: "int", required: true, min: 1, default: 40, affix: "days" },
        { key: "r2Pct", label: "Segment 2 rate (revised)", type: "pct", required: true, default: 3.75, affix: "%", tip: "New administered rate after the bank's revision (e.g. following a central-bank move — pass-through is not one-for-one)." },
        { key: "d2", label: "Segment 2 days", type: "int", required: true, min: 1, default: 50, affix: "days" }
      ],
      compute(v) {
        const P = v.principal, b = Number(v.basis);
        const r1 = v.r1Pct / 100, r2 = v.r2Pct / 100;
        const I1 = P * r1 * v.d1 / b, I2 = P * r2 * v.d2 / b;
        return {
          headline: [{ label: `Total interest (${v.d1 + v.d2} days)`, value: fmtMoney(I1 + I2) }],
          rows: [
            { k: `Days 1–${v.d1} @ ${fmtPct(r1, 2)}`, v: fmtMoney(I1) },
            { k: `Days ${v.d1 + 1}–${v.d1 + v.d2} @ ${fmtPct(r2, 2)}`, v: fmtMoney(I2) }
          ],
          trace: [
            { rule: "SEGMENTED_ACCRUAL", substitution: `seg1 = ${fmtMoney(P)} × ${fmtPct(r1, 2)} × ${v.d1}/${b}`, result: fmtMoney(I1), explain: "Accrual under the opening administered rate, up to the revision's effective date." },
            { rule: "SEGMENTED_ACCRUAL", substitution: `seg2 = ${fmtMoney(P)} × ${fmtPct(r2, 2)} × ${v.d2}/${b}`, result: fmtMoney(I2), explain: "Accrual under the revised rate from its effective date. The old rate version is closed, not overwritten." },
            { rule: "SIMPLE_INTEREST", substitution: `total = ${fmtMoney(I1)} + ${fmtMoney(I2)}`, result: fmtMoney(I1 + I2), explain: "Period total across both effective-dated segments." }
          ],
          warnings: [], assumptions: [],
          bars: [
            { label: "Segment 1", value: I1, fmt: fmtMoney(I1) },
            { label: "Segment 2", value: I2, fmt: fmtMoney(I2), tone: "copper" }
          ]
        };
      }
    },

    /* ============ 4 · FLOATING / RFR ============ */
    {
      id: "floating",
      title: "Floating / RFR",
      tagline: "Customer rate = benchmark + signed margin, bounded by floor and cap. RFRs compound daily in arrears.",
      sourceTab: "Workbook 05 · Master §8, §12, §14",
      fields: [
        { key: "principal", label: "Principal / utilised", type: "money", required: true, noNeg: true, default: 20000000, affix: "$" },
        { key: "benchPct", label: "Benchmark rate", type: "pct", required: true, default: 5.30, affix: "%", tip: "E.g. compounded SOFR / SONIA / CORRA, or a term RFR fixing." },
        { key: "marginPct", label: "Signed margin", type: "pct", required: true, default: 1.50, affix: "%", tip: "Positive for lending (added), negative for deposits (deducted). One kernel serves both sides." },
        { key: "floorPct", label: "Floor (optional)", type: "pct", required: false, default: "", affix: "%", tip: "Minimum all-in rate. Common contractual floor on RFR loans is 0% on the index or all-in." },
        { key: "capPct", label: "Cap (optional)", type: "pct", required: false, default: "", affix: "%", tip: "Maximum all-in rate." },
        F.days(30),
        F.basis(360),
        { key: "sect_rfr", sectionLabel: "Compounded-in-arrears demo · 5 daily fixings" },
        { key: "rfr1", label: "Day 1 O/N rate", type: "pct", required: true, default: 5.30, affix: "%" },
        { key: "rfr2", label: "Day 2 O/N rate", type: "pct", required: true, default: 5.31, affix: "%" },
        { key: "rfr3", label: "Day 3 O/N rate", type: "pct", required: true, default: 5.29, affix: "%" },
        { key: "rfr4", label: "Day 4 O/N rate", type: "pct", required: true, default: 5.30, affix: "%" },
        { key: "rfr5", label: "Day 5 O/N rate", type: "pct", required: true, default: 5.32, affix: "%" }
      ],
      crossValidate(v) {
        const errs = {};
        if (v.floorPct !== "" && v.capPct !== "" && Number(v.floorPct) > Number(v.capPct))
          errs.floorPct = "Floor cannot exceed the cap (unsupported combination).";
        return errs;
      },
      compute(v) {
        const P = v.principal, b = Number(v.basis), d = v.days;
        const bench = v.benchPct / 100, margin = v.marginPct / 100;
        const hasFloor = v.floorPct !== "" && v.floorPct !== null;
        const hasCap = v.capPct !== "" && v.capPct !== null;
        const floor = hasFloor ? Number(v.floorPct) / 100 : -Infinity;
        const cap = hasCap ? Number(v.capPct) / 100 : Infinity;
        const raw = bench + margin;
        const allIn = Math.min(Math.max(raw, floor), cap);
        const I = P * allIn * d / b;

        // RFR compounded-in-arrears build (5 days, daily factor 1 + r/basis)
        const dailies = [v.rfr1, v.rfr2, v.rfr3, v.rfr4, v.rfr5].map(x => Number(x) / 100);
        let factor = 1;
        const rfrRows = dailies.map((rr, i) => {
          const f = 1 + rr / b;
          factor *= f;
          return { k: `Day ${i + 1} — O/N ${fmtPct(rr, 2)}`, v: `factor ${fmtFactor(f)}  ·  running ${fmtFactor(factor)}` };
        });
        const periodRate = factor - 1;
        const annualised = periodRate * b / dailies.length;

        const warnings = [];
        const assumptions = [];
        if (raw !== allIn) warnings.push(`The raw rate ${fmtPct(raw)} was bounded to ${fmtPct(allIn)} by the ${raw < floor ? "floor" : "cap"}.`);
        if (allIn < 0) assumptions.push("Assumption required: the all-in rate is negative and no floor binds. Whether negative benchmarks are permitted (and where zero floors apply) is an open design decision — Master §39.5.");

        return {
          headline: [
            { label: "All-in rate", value: fmtPct(allIn), note: `benchmark ${fmtPct(bench, 2)} ${margin >= 0 ? "+" : "−"} margin ${fmtPct(Math.abs(margin), 2)}${hasFloor || hasCap ? " · bounded" : ""}` },
            { label: `Interest for ${d} days`, value: fmtMoney(I), tone: I >= 0 ? "" : "neg" }
          ],
          rows: rfrRows.concat([
            { k: "Compounded period rate (5 days)", v: fmtPct(periodRate, 5) },
            { k: `Annualised (× ${b}/5)`, v: fmtPct(annualised) }
          ]),
          trace: [
            { rule: "SIGNED_MARGIN", substitution: `rate = ${fmtPct(bench, 2)} + (${fmtPct(margin, 2)})`, result: fmtPct(raw), explain: "Margin added for loans, deducted for deposits — the sign carries the side." },
            { rule: "BOUNDS_CLAMP", substitution: `all-in = clamp(${fmtPct(raw)}, floor ${hasFloor ? fmtPct(floor, 2) : "—"}, cap ${hasCap ? fmtPct(cap, 2) : "—"})`, result: fmtPct(allIn), explain: "Floors protect lender income when the index falls; caps protect the borrower (or bound deposit cost)." },
            { rule: "SIMPLE_INTEREST", substitution: `I = ${fmtMoney(P)} × ${fmtPct(allIn)} × ${d}/${b}`, result: fmtMoney(I), explain: "Period accrual at the resolved all-in rate." },
            { rule: "RFR_COMPOUND", substitution: `Π(1 + RFR_d/${b}) − 1 = ${fmtFactor(periodRate)};  × ${b}/5`, result: fmtPct(annualised), explain: "The geometric build of daily overnight fixings — slightly above the simple average. Lookback, observation shift and lockout conventions sit around this core (Master §8)." }
          ],
          warnings, assumptions, bars: null
        };
      }
    },

    /* ============ 5 · TIERED vs BANDED ============ */
    {
      id: "tieredbanded",
      title: "Tiered vs banded",
      tagline: "Whole-balance step function vs progressive slices — two distinct algorithms, and a pricing decision worth basis points.",
      sourceTab: "Workbook 06 · Master §9–§11",
      fields: [
        { key: "balance", label: "Available balance", type: "money", required: true, noNeg: true, default: 7500000, affix: "$" },
        F.days(365),
        F.basis(365),
        { key: "sect_sched", sectionLabel: "Rate schedule · contiguous bands from $0" },
        { key: "u1", label: "Band 1 upper limit", type: "money", required: true, min: 0.01, default: 1000000, affix: "$", tip: "Band 1 runs from $0 to this limit." },
        { key: "r1Pct", label: "Band 1 rate", type: "pct", required: true, default: 2, affix: "%" },
        { key: "u2", label: "Band 2 upper limit", type: "money", required: true, min: 0.01, default: 5000000, affix: "$", tip: "Band 2 runs from the Band 1 limit to this limit; Band 3 is everything above." },
        { key: "r2Pct", label: "Band 2 rate", type: "pct", required: true, default: 3, affix: "%" },
        { key: "r3Pct", label: "Band 3 rate (above)", type: "pct", required: true, default: 4, affix: "%" }
      ],
      crossValidate(v) {
        const errs = {};
        if (Number(v.u2) <= Number(v.u1)) errs.u2 = "Band 2 limit must be greater than Band 1 limit.";
        return errs;
      },
      compute(v) {
        const B = v.balance, d = v.days, b = Number(v.basis);
        const u1 = v.u1, u2 = v.u2;
        const r1 = v.r1Pct / 100, r2 = v.r2Pct / 100, r3 = v.r3Pct / 100;
        const t = d / b;
        // TIERED — whole balance at the rate of its tier
        const tierRate = B <= u1 ? r1 : (B <= u2 ? r2 : r3);
        const tiered = B * tierRate * t;
        // BANDED — progressive slices (workbook formulas)
        const s1 = Math.max(0, Math.min(B, u1));
        const s2 = Math.max(0, Math.min(B, u2) - u1);
        const s3 = Math.max(0, B - u2);
        const i1 = s1 * r1 * t, i2 = s2 * r2 * t, i3 = s3 * r3 * t;
        const banded = i1 + i2 + i3;
        const blended = B > 0 ? banded / B / t : 0;
        return {
          headline: [
            { label: "Tiered (whole balance)", value: fmtMoney(tiered), note: `Entire balance at ${fmtPct(tierRate, 2)}` },
            { label: "Banded (progressive)", value: fmtMoney(banded), note: `Blended effective rate ${fmtPct(blended, 2)}` },
            { label: "Difference (tiered − banded)", value: fmtMoney(tiered - banded), tone: "copper", note: "The pricing decision the engine must make selectable" }
          ],
          rows: [
            { k: `Slice 1 — ${fmtMoney(s1, 0)} @ ${fmtPct(r1, 2)}`, v: fmtMoney(i1) },
            { k: `Slice 2 — ${fmtMoney(s2, 0)} @ ${fmtPct(r2, 2)}`, v: fmtMoney(i2) },
            { k: `Slice 3 — ${fmtMoney(s3, 0)} @ ${fmtPct(r3, 2)}`, v: fmtMoney(i3) }
          ],
          trace: [
            { rule: "TIERED", substitution: `tier of ${fmtMoney(B, 0)} → ${fmtPct(tierRate, 2)};  I = ${fmtMoney(B, 0)} × ${fmtPct(tierRate, 2)} × ${d}/${b}`, result: fmtMoney(tiered), explain: "Crossing a threshold re-prices the whole balance — the 'cliff'. Marketing-friendly; costs more on deposits with rising schedules." },
            { rule: "BANDED", substitution: `${fmtMoney(s1, 0)}×${fmtPct(r1, 2)} + ${fmtMoney(s2, 0)}×${fmtPct(r2, 2)} + ${fmtMoney(s3, 0)}×${fmtPct(r3, 2)}, × ${d}/${b}`, result: fmtMoney(banded), explain: "Smooth and monotonic — protects the bank's blended cost of funds. Regulation DD treats these as different disclosure methods." },
            { rule: "BLENDED_RATE", substitution: `${fmtMoney(banded)} / ${fmtMoney(B, 0)} × ${b}/${d}`, result: fmtPct(blended, 2), explain: "The annualised single-rate equivalent of the band build-up." }
          ],
          warnings: [], assumptions: [],
          bars: [
            { label: "Tiered", value: tiered, fmt: fmtMoney(tiered), tone: "copper" },
            { label: "Banded", value: banded, fmt: fmtMoney(banded) }
          ]
        };
      }
    },

    /* ============ 6 · LENDING ============ */
    {
      id: "lending",
      title: "Lending",
      tagline: "Overdraft splits at the authorised limit; a revolver prices what is drawn and, separately, what is committed but undrawn.",
      sourceTab: "Workbook 08 · Master §17",
      fields: [
        { key: "sect_od", sectionLabel: "Overdraft · authorised + excess" },
        { key: "odLimit", label: "Authorised limit", type: "money", required: true, noNeg: true, default: 2000000, affix: "$" },
        { key: "odPeak", label: "Peak overdrawn balance", type: "money", required: true, noNeg: true, default: 2500000, affix: "$" },
        { key: "odAuthPct", label: "Authorised rate", type: "pct", required: true, default: 7, affix: "%" },
        { key: "odExcessPct", label: "Excess rate", type: "pct", required: true, default: 12, affix: "%", tip: "Punitive rate on the slice above the limit — deterrent and revenue." },
        { key: "odDays", label: "Days", type: "int", required: true, min: 1, default: 10, affix: "days" },
        { key: "odBasis", label: "Day-count basis", type: "select", required: true, default: "365", options: [["360", "Actual/360"], ["365", "Actual/365 (Fixed)"]] },
        { key: "sect_rev", sectionLabel: "Revolving line of credit" },
        { key: "commitment", label: "Commitment (limit)", type: "money", required: true, noNeg: true, default: 50000000, affix: "$" },
        { key: "drawn", label: "Drawn amount", type: "money", required: true, noNeg: true, default: 30000000, affix: "$" },
        { key: "allInPct", label: "Drawn all-in rate", type: "pct", required: true, default: 7.05, affix: "%", tip: "E.g. SOFR + 175 bps resolved via the floating calculator." },
        { key: "commitFeePct", label: "Commitment fee (undrawn)", type: "pct", required: true, default: 0.35, affix: "%" },
        { key: "revDays", label: "Days", type: "int", required: true, min: 1, default: 30, affix: "days" },
        { key: "revBasis", label: "Day-count basis", type: "select", required: true, default: "360", options: [["360", "Actual/360"], ["365", "Actual/365 (Fixed)"]] },
        { key: "arrangeBps", label: "Arrangement fee (optional)", type: "pct", required: false, default: "", affix: "bps", tip: "One-time fee in basis points on the full commitment, recognised separately at close (e.g. 50)." }
      ],
      crossValidate(v) {
        const errs = {};
        if (Number(v.drawn) > Number(v.commitment))
          errs.drawn = "Drawn amount cannot exceed the commitment (unsupported combination).";
        return errs;
      },
      compute(v) {
        const ob = Number(v.odBasis), rb = Number(v.revBasis);
        const auth = Math.min(v.odPeak, v.odLimit) * (v.odAuthPct / 100) * v.odDays / ob;
        const excessAmt = Math.max(0, v.odPeak - v.odLimit);
        const excess = excessAmt * (v.odExcessPct / 100) * v.odDays / ob;
        const drawnI = v.drawn * (v.allInPct / 100) * v.revDays / rb;
        const undrawn = v.commitment - v.drawn;
        const commitF = undrawn * (v.commitFeePct / 100) * v.revDays / rb;
        const hasArr = v.arrangeBps !== "" && v.arrangeBps !== null;
        const arrange = hasArr ? v.commitment * Number(v.arrangeBps) / 10000 : null;

        const trace = [
          { rule: "OD_SPLIT", substitution: `auth = min(${fmtMoney(v.odPeak, 0)}, ${fmtMoney(v.odLimit, 0)}) × ${fmtPct(v.odAuthPct / 100, 2)} × ${v.odDays}/${ob}`, result: fmtMoney(auth), explain: "The slice inside the authorised limit prices at the facility rate." },
          { rule: "OD_SPLIT", substitution: `excess = ${fmtMoney(excessAmt, 0)} × ${fmtPct(v.odExcessPct / 100, 2)} × ${v.odDays}/${ob}`, result: fmtMoney(excess), explain: "Everything above the limit prices at the punitive excess rate." },
          { rule: "SIMPLE_INTEREST", substitution: `drawn = ${fmtMoney(v.drawn, 0)} × ${fmtPct(v.allInPct / 100, 2)} × ${v.revDays}/${rb}`, result: fmtMoney(drawnI), explain: "Interest on utilised funds at the resolved all-in rate." },
          { rule: "COMMITMENT_FEE", substitution: `fee = ${fmtMoney(undrawn, 0)} × ${fmtPct(v.commitFeePct / 100, 2)} × ${v.revDays}/${rb}`, result: fmtMoney(commitF), explain: "The bank earns on reserved capacity even with zero drawdown." }
        ];
        if (arrange !== null) trace.push({
          rule: "ARRANGEMENT_FEE", substitution: `fee = ${fmtMoney(v.commitment, 0)} × ${v.arrangeBps}/10,000`,
          result: fmtMoney(arrange), explain: "One-time, recognised separately at close — not part of running period revenue."
        });

        return {
          headline: [
            { label: `Overdraft interest (${v.odDays} days)`, value: fmtMoney(auth + excess) },
            { label: `Revolver period revenue (${v.revDays} days)`, value: fmtMoney(drawnI + commitF) }
          ],
          rows: [
            { k: `OD — authorised ${fmtMoney(Math.min(v.odPeak, v.odLimit), 0)} @ ${fmtPct(v.odAuthPct / 100, 2)}`, v: fmtMoney(auth) },
            { k: `OD — excess ${fmtMoney(excessAmt, 0)} @ ${fmtPct(v.odExcessPct / 100, 2)}`, v: fmtMoney(excess) },
            { k: `Revolver — drawn interest`, v: fmtMoney(drawnI) },
            { k: `Revolver — commitment fee on ${fmtMoney(undrawn, 0)} undrawn`, v: fmtMoney(commitF) }
          ].concat(arrange !== null ? [{ k: "Arrangement fee (one-time, at close)", v: fmtMoney(arrange) }] : []),
          trace, warnings: [], assumptions: [],
          bars: [
            { label: "OD authorised", value: auth, fmt: fmtMoney(auth) },
            { label: "OD excess", value: excess, fmt: fmtMoney(excess), tone: "red" },
            { label: "Drawn interest", value: drawnI, fmt: fmtMoney(drawnI) },
            { label: "Commitment fee", value: commitF, fmt: fmtMoney(commitF), tone: "copper" }
          ]
        };
      }
    },

    /* ============ 7 · NOTIONAL POOLING ============ */
    {
      id: "pooling",
      title: "Notional pooling",
      tagline: "Offset debit and credit balances without moving funds; the improvement is the value the bank prices against.",
      sourceTab: "Workbook 09 · Master §18, §36",
      fields: [
        { key: "surplusA", label: "Entity A surplus (credit)", type: "money", required: true, noNeg: true, default: 5000000, affix: "$" },
        { key: "deficitB", label: "Entity B deficit (debit)", type: "money", required: true, noNeg: true, default: 4000000, affix: "$", tip: "Enter as a positive amount." },
        { key: "creditPct", label: "Credit (deposit) rate", type: "pct", required: true, default: 2, affix: "%" },
        { key: "debitPct", label: "Debit (overdraft) rate", type: "pct", required: true, default: 6, affix: "%" },
        F.days(30),
        F.basis(360)
      ],
      compute(v) {
        const t = v.days / Number(v.basis);
        const earn = v.surplusA * (v.creditPct / 100) * t;
        const pay = v.deficitB * (v.debitPct / 100) * t;
        const standalone = earn - pay;
        const net = v.surplusA - v.deficitB;
        const warnings = [], assumptions = [];
        let pooled = null, improvement = null;
        if (net >= 0) {
          pooled = net * (v.creditPct / 100) * t;
          improvement = pooled - standalone;
        } else {
          assumptions.push("Assumption required: the pool nets to a deficit. The source material specifies pooled economics only for a net-positive pool (Workbook 09); treatment of a net-negative pool — and how benefits/charges are allocated to participants — is an open design decision (Master §39.4). No figure is computed rather than guessing.");
        }
        const headline = [
          { label: "Standalone net (cost) / income", value: fmtMoney(standalone), tone: standalone < 0 ? "neg" : "pos" }
        ];
        if (pooled !== null) {
          headline.push({ label: "Pooled net credit interest", value: fmtMoney(pooled), tone: "pos" });
          headline.push({ label: "Economic improvement", value: fmtMoney(improvement), tone: "copper", note: "Priced via a pooling fee + benefit-share" });
        }
        const trace = [
          { rule: "SIMPLE_INTEREST", substitution: `earn = ${fmtMoney(v.surplusA, 0)} × ${fmtPct(v.creditPct / 100, 2)} × ${v.days}/${v.basis};  pay = ${fmtMoney(v.deficitB, 0)} × ${fmtPct(v.debitPct / 100, 2)} × ${v.days}/${v.basis}`, result: `${fmtMoney(earn)} earned · ${fmtMoney(pay)} paid`, explain: "Each legal entity priced standalone at its own side's rate." }
        ];
        if (pooled !== null) trace.push(
          { rule: "POOL_OFFSET", substitution: `pooled = (${fmtMoney(v.surplusA, 0)} − ${fmtMoney(v.deficitB, 0)}) × ${fmtPct(v.creditPct / 100, 2)} × ${v.days}/${v.basis}`, result: fmtMoney(pooled), explain: "Debit and credit balances offset notionally — funds do not move; legal balances are preserved separately from the economic netting." },
          { rule: "POOL_OFFSET", substitution: `improvement = ${fmtMoney(pooled)} − (${fmtMoney(standalone)})`, result: fmtMoney(improvement), explain: "The debit-rate cost on the overlap disappears. This is the value the bank monetises (Master §36)." }
        );
        return {
          headline,
          rows: [
            { k: "Standalone — interest earned on surplus", v: fmtMoney(earn) },
            { k: "Standalone — interest paid on deficit", v: fmtMoney(pay) },
            { k: "Net pool position", v: fmtMoney(net, 0) }
          ],
          trace, warnings, assumptions, bars: null
        };
      }
    },

    /* ============ 8 · RELATIONSHIP P&L ============ */
    {
      id: "pnl",
      title: "Relationship P&L",
      tagline: "One relationship, one month: four products, both margin directions, two day-counts — netting into a single figure.",
      sourceTab: "Workbook 10 · Master §33, §38",
      fields: [
        { key: "sect_dep", sectionLabel: "Deposits · interest the bank pays" },
        { key: "opBal", label: "Operating deposit balance", type: "money", required: true, noNeg: true, default: 10000000, affix: "$" },
        { key: "opRate", label: "Operating credited rate", type: "pct", required: true, default: 3.5, affix: "%" },
        { key: "svBal", label: "Savings balance", type: "money", required: true, noNeg: true, default: 7500000, affix: "$" },
        { key: "svRate", label: "Savings blended rate", type: "pct", required: true, default: 3.2, affix: "%", tip: "E.g. the banded blended rate from the Tiered vs banded calculator." },
        { key: "depDays", label: "Days (deposits)", type: "int", required: true, min: 1, default: 30, affix: "days" },
        { key: "sect_lend", sectionLabel: "Lending & fees · income the bank earns" },
        { key: "rvBal", label: "Revolver drawn", type: "money", required: true, noNeg: true, default: 30000000, affix: "$" },
        { key: "rvRate", label: "Revolver all-in rate", type: "pct", required: true, default: 7.05, affix: "%" },
        { key: "cfBal", label: "Undrawn commitment", type: "money", required: true, noNeg: true, default: 20000000, affix: "$" },
        { key: "cfRate", label: "Commitment fee rate", type: "pct", required: true, default: 0.35, affix: "%" },
        { key: "lendDays", label: "Days (lending)", type: "int", required: true, min: 1, default: 30, affix: "days" },
        { key: "odAuthBal", label: "OD authorised slice", type: "money", required: true, noNeg: true, default: 2000000, affix: "$" },
        { key: "odAuthRate", label: "OD authorised rate", type: "pct", required: true, default: 7, affix: "%" },
        { key: "odExcBal", label: "OD excess slice", type: "money", required: true, noNeg: true, default: 500000, affix: "$" },
        { key: "odExcRate", label: "OD excess rate", type: "pct", required: true, default: 12, affix: "%" },
        { key: "odDays", label: "Days (overdraft)", type: "int", required: true, min: 1, default: 10, affix: "days" }
      ],
      compute(v) {
        // Workbook 10 leg conventions: deposits Act/365 (paid, negative);
        // revolver & commitment Act/360; OD Act/365 (earned, positive).
        const legs = [
          { k: "Deposit — operating (paid)", amt: -(v.opBal * v.opRate / 100 * v.depDays / 365), sub: `−${fmtMoney(v.opBal, 0)} × ${fmtPct(v.opRate / 100, 2)} × ${v.depDays}/365` },
          { k: "Deposit — savings (paid)", amt: -(v.svBal * v.svRate / 100 * v.depDays / 365), sub: `−${fmtMoney(v.svBal, 0)} × ${fmtPct(v.svRate / 100, 2)} × ${v.depDays}/365` },
          { k: "Revolver interest (earned)", amt: v.rvBal * v.rvRate / 100 * v.lendDays / 360, sub: `${fmtMoney(v.rvBal, 0)} × ${fmtPct(v.rvRate / 100, 2)} × ${v.lendDays}/360` },
          { k: "Commitment fee (earned)", amt: v.cfBal * v.cfRate / 100 * v.lendDays / 360, sub: `${fmtMoney(v.cfBal, 0)} × ${fmtPct(v.cfRate / 100, 2)} × ${v.lendDays}/360` },
          { k: "Overdraft — authorised (earned)", amt: v.odAuthBal * v.odAuthRate / 100 * v.odDays / 365, sub: `${fmtMoney(v.odAuthBal, 0)} × ${fmtPct(v.odAuthRate / 100, 2)} × ${v.odDays}/365` },
          { k: "Overdraft — excess (earned)", amt: v.odExcBal * v.odExcRate / 100 * v.odDays / 365, sub: `${fmtMoney(v.odExcBal, 0)} × ${fmtPct(v.odExcRate / 100, 2)} × ${v.odDays}/365` }
        ];
        const net = legs.reduce((a, l) => a + l.amt, 0);
        return {
          headline: [{ label: "Net interest & fee income (month)", value: fmtMoney(net), tone: net >= 0 ? "pos" : "neg", note: "Five rate structures, two day-counts, both margin directions — one figure" }],
          rows: legs.map(l => ({ k: l.k, v: fmtMoney(l.amt) })),
          trace: legs.map(l => ({
            rule: l.k.includes("Commitment") ? "COMMITMENT_FEE" : (l.k.includes("Overdraft") ? "OD_SPLIT" : "SIMPLE_INTEREST"),
            substitution: l.sub, result: fmtMoney(l.amt),
            explain: l.amt < 0 ? "Deposit leg: interest the bank pays (margin deducted side)." : "Asset/fee leg: income the bank earns (margin added side)."
          })).concat([{ rule: "NII", substitution: legs.map(l => fmtMoney(l.amt)).join("  +  "), result: fmtMoney(net), explain: "The relationship-level monthly P&L — scaled across a book, this is the institution's net interest income." }]),
          warnings: [], assumptions: [],
          bars: legs.map(l => ({ label: l.k.replace(/ \((earned|paid)\)/, ""), value: Math.abs(l.amt), fmt: fmtMoney(l.amt), tone: l.amt < 0 ? "red" : (l.k.includes("fee") ? "copper" : "green") }))
        };
      }
    }
  ];

  /* ------------- convenience: compute by id with raw string inputs ------------- */
  function getCalc(id) { return CALCS.find(c => c.id === id); }

  function runCalc(id, rawValues) {
    const calc = getCalc(id);
    const errors = {};
    const values = {};
    calc.fields.forEach(f => {
      if (f.sectionLabel) return;
      const raw = rawValues[f.key];
      const err = validateField(f, raw);
      if (err) { errors[f.key] = err; return; }
      const s = String(raw ?? "").trim();
      if (f.type === "select") values[f.key] = s;
      else if (s === "") values[f.key] = "";
      else values[f.key] = parseNum(s);
    });
    if (Object.keys(errors).length === 0 && calc.crossValidate) {
      Object.assign(errors, calc.crossValidate(values));
    }
    if (Object.keys(errors).length > 0) return { ok: false, errors };
    return { ok: true, errors: {}, output: calc.compute(values), values };
  }

  return { RULES, CALCS, getCalc, runCalc, validateField, parseNum, fmtMoney, fmtPct, fmtFactor, round2 };
})();

/* ============================================================================
   APP SHELL — browser-only UI layer
   State: appState, userInputs, scenarios, calculationResults,
          validationErrors, assumptions, auditTrail (per spec).
   ============================================================================ */
if (typeof document !== "undefined") (() => {

  const LS_SCN = "irme.scenarios.v1";
  const LS_THEME = "irme.theme";
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /* ------------------------------ state ------------------------------ */
  const appState = { view: "overview", calcId: "daycount", theme: localStorage.getItem(LS_THEME) || "light", compareIds: [] };
  const userInputs = {};            // calcId -> { fieldKey: rawString }
  let calculationResults = null;    // last successful output for active calc
  let validationErrors = {};        // fieldKey -> message for active calc
  const assumptions = [             // global, sourced — rendered in Methodology
    "All default values are the workbook's illustrative placeholders, not pricing recommendations (Master end-note).",
    "Percent fields are entered as percentages (5 = 5%); money fields accept commas.",
    "30/360 is documented in the master (§5) but requires date-based month logic; this simulator implements the three day-based conventions of Workbook 02 — see Limitations."
  ];
  const auditTrail = [];            // { ts, msg }
  let scenarios = loadScenarios();

  function loadScenarios() {
    try { return JSON.parse(localStorage.getItem(LS_SCN) || "[]"); } catch { return []; }
  }
  function persistScenarios() { localStorage.setItem(LS_SCN, JSON.stringify(scenarios)); }
  function audit(msg) {
    auditTrail.unshift({ ts: new Date(), msg });
    if (auditTrail.length > 30) auditTrail.pop();
  }
  function toast(msg) {
    const t = $("#toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(toast._h); toast._h = setTimeout(() => t.classList.remove("show"), 2200);
  }

  /* ------------------------------ theme ------------------------------ */
  function applyTheme() {
    document.documentElement.dataset.theme = appState.theme;
    const dark = appState.theme === "dark";
    $$("#themeToggle,[id=themeToggleTop]").forEach(b => b.setAttribute("aria-pressed", String(dark)));
    const lab = $(".theme-label"); if (lab) lab.textContent = dark ? "Light mode" : "Dark mode";
    $("#themeToggle").setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
  }
  function toggleTheme() {
    appState.theme = appState.theme === "dark" ? "light" : "dark";
    localStorage.setItem(LS_THEME, appState.theme); applyTheme();
  }
  $("#themeToggle").addEventListener("click", toggleTheme);
  $("#themeToggleTop").addEventListener("click", toggleTheme);

  /* ------------------------------ navigation ------------------------------ */
  const VIEW_META = {
    overview: ["Interest rate management engine", "Overview"],
    dashboard: ["Workspace status", "Dashboard"],
    simulator: ["Rules workbench", "Simulator"],
    scenarios: ["Saved work", "Scenarios"],
    reports: ["Exports & print", "Reports"],
    help: ["How it works", "Methodology"]
  };
  function navigate(view) {
    appState.view = view;
    $$(".view").forEach(v => v.hidden = v.id !== "view-" + view);
    $$(".nav-item,.bn-item").forEach(b => {
      if (b.dataset.view === view) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    const [eb, ti] = VIEW_META[view];
    $("#topEyebrow").textContent = eb; $("#topTitle").textContent = ti;
    renderView(view);
    $("#main").focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }
  $$("[data-view]").forEach(b => b.addEventListener("click", () => navigate(b.dataset.view)));

  function renderView(view) {
    if (view === "overview") renderOverview();
    if (view === "dashboard") renderDashboard();
    if (view === "simulator") renderSimulator();
    if (view === "scenarios") renderScenarios();
    if (view === "reports") renderReports();
    if (view === "help") renderHelp();
  }

  /* ------------------------------ overview ------------------------------ */
  function renderOverview() {
    $("#view-overview").innerHTML = `
      <div class="hero">
        <span class="eyebrow">Corporate cash management &amp; lending</span>
        <h2>Every rate, every structure, every dollar — traceable.</h2>
        <p>An interactive workbench for the interest rate management engine: simulate day-count, simple vs compound, managed-fixed revisions, floating/RFR, tiered vs banded schedules, lending facilities, notional pooling and the full relationship P&amp;L — with every result explained rule by rule.</p>
        <div class="hero-cta">
          <button class="btn btn-primary" data-view="simulator">Launch simulator</button>
          <button class="btn btn-ghost" data-view="help">Read the methodology</button>
        </div>
        <div class="hero-stats">
          <div class="hero-stat"><div class="v">5</div><div class="l">Rate structures</div></div>
          <div class="hero-stat"><div class="v">8</div><div class="l">Live calculators</div></div>
          <div class="hero-stat"><div class="v">640</div><div class="l">Base combinations in the core grid</div></div>
          <div class="hero-stat"><div class="v">${Object.keys(IRME.RULES).length}</div><div class="l">Traceable business rules</div></div>
        </div>
      </div>
      <div class="grid grid-3" style="margin-top:18px">
        <div class="card feature">
          <span class="ic"><svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h10"/></svg></span>
          <h3>Rule-by-rule traceability</h3>
          <p>Every figure expands into its calculation trace: the rule applied, the exact substitution, the result, and a plain-English explanation.</p>
        </div>
        <div class="card feature">
          <span class="ic"><svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18"/><circle cx="12" cy="12" r="9"/></svg></span>
          <h3>No invented logic</h3>
          <p>Formulas come 1:1 from the consolidated master and workbook. Where the source leaves a decision open, the app raises an "Assumption required" flag instead of guessing.</p>
        </div>
        <div class="card feature">
          <span class="ic"><svg viewBox="0 0 24 24"><path d="M12 3l8 4-8 4-8-4 8-4z"/><path d="M4 11l8 4 8-4"/><path d="M4 15l8 4 8-4"/></svg></span>
          <h3>Scenarios &amp; exports</h3>
          <p>Save scenarios locally, duplicate and compare them side by side, export CSV or JSON, print a clean report, or copy an executive summary.</p>
        </div>
      </div>`;
    $$("#view-overview [data-view]").forEach(b => b.addEventListener("click", () => navigate(b.dataset.view)));
  }

  /* ------------------------------ dashboard ------------------------------ */
  function renderDashboard() {
    const calc = IRME.getCalc(appState.calcId);
    const errCount = Object.keys(validationErrors).length;
    const lastHead = calculationResults ? calculationResults.headline[calculationResults.headline.length - 1] : null;
    const assumeCount = calculationResults ? calculationResults.assumptions.length : 0;
    const status =
      errCount > 0 ? `<span class="badge b-red"><span class="badge-dot"></span>${errCount} validation issue${errCount > 1 ? "s" : ""}</span>` :
      assumeCount > 0 ? `<span class="badge b-copper"><span class="badge-dot"></span>Assumption required</span>` :
      calculationResults ? `<span class="badge b-green"><span class="badge-dot"></span>Valid · calculated</span>` :
      `<span class="badge b-neutral">Not yet run</span>`;

    $("#view-dashboard").innerHTML = `
      <div class="grid grid-4">
        <div class="card kpi">
          <span class="kpi-label">Saved scenarios</span>
          <span class="kpi-value num">${scenarios.length}</span>
          <span class="kpi-meta">stored locally in this browser</span>
        </div>
        <div class="card kpi">
          <span class="kpi-label">Active calculator</span>
          <span class="kpi-value" style="font-size:19px">${esc(calc.title)}</span>
          <span class="kpi-meta">${esc(calc.sourceTab)}</span>
        </div>
        <div class="card kpi">
          <span class="kpi-label">Workflow status</span>
          <span class="kpi-value" style="font-size:16px">${status}</span>
          <span class="kpi-meta">${assumeCount ? assumeCount + " open assumption flag" + (assumeCount > 1 ? "s" : "") : "all inputs resolved by rules"}</span>
        </div>
        <div class="card kpi">
          <span class="kpi-label">Latest key result</span>
          <span class="kpi-value num" style="font-size:21px">${lastHead ? esc(lastHead.value) : "—"}</span>
          <span class="kpi-meta">${lastHead ? esc(lastHead.label) : "run a calculation to populate"}</span>
        </div>
      </div>

      <div class="grid grid-2" style="margin-top:16px">
        <div class="card">
          <h3 class="card-title">Pick up where you left off</h3>
          <p class="card-sub">Jump straight into a calculator.</p>
          <div class="chiprow" style="margin:0">
            ${IRME.CALCS.map(c => `<button class="chip" data-calc="${c.id}">${esc(c.title)}</button>`).join("")}
          </div>
        </div>
        <div class="card">
          <h3 class="card-title">Recent activity</h3>
          <p class="card-sub">Audit trail of calculations, saves and exports (this session).</p>
          ${auditTrail.length === 0
            ? `<div class="empty" style="padding:18px"><p>No activity yet. Run a calculation in the simulator to start the trail.</p></div>`
            : `<ul class="list-plain">${auditTrail.slice(0, 8).map(a =>
                `<li class="audit-row"><span>${esc(a.msg)}</span><time>${a.ts.toLocaleTimeString()}</time></li>`).join("")}</ul>`}
        </div>
      </div>`;
    $$("#view-dashboard [data-calc]").forEach(b => b.addEventListener("click", () => {
      appState.calcId = b.dataset.calc; navigate("simulator");
    }));
  }

  /* ------------------------------ simulator ------------------------------ */
  function getInputs(calc) {
    if (!userInputs[calc.id]) {
      userInputs[calc.id] = {};
      calc.fields.forEach(f => { if (!f.sectionLabel) userInputs[calc.id][f.key] = f.default === undefined ? "" : String(f.default); });
    }
    return userInputs[calc.id];
  }

  function renderSimulator() {
    const calc = IRME.getCalc(appState.calcId);
    const vals = getInputs(calc);

    $("#view-simulator").innerHTML = `
      <div class="chiprow" role="tablist" aria-label="Calculators">
        ${IRME.CALCS.map(c => `<button class="chip" role="tab" data-calc="${c.id}" aria-pressed="${c.id === calc.id}">${esc(c.title)}</button>`).join("")}
      </div>
      <div class="sim-layout">
        <div class="card">
          <h3 class="card-title">${esc(calc.title)}</h3>
          <p class="card-sub">${esc(calc.tagline)} <span class="badge b-neutral" style="margin-left:4px">${esc(calc.sourceTab)}</span></p>
          <form id="simForm" novalidate>
            <div class="form-grid">
              ${calc.fields.map(f => f.sectionLabel
                ? `<div class="form-section">${esc(f.sectionLabel)}</div>`
                : fieldHTML(f, vals[f.key])).join("")}
            </div>
            <div class="sticky-actions no-print">
              <button type="button" class="btn btn-primary" id="btnSave">
                <svg viewBox="0 0 24 24"><path d="M5 5h11l3 3v11H5z"/><path d="M9 5v5h6V5"/><path d="M8 14h8v5H8z"/></svg>Save as scenario</button>
              <button type="button" class="btn btn-ghost" id="btnReset">Reset to defaults</button>
            </div>
          </form>
        </div>
        <div class="results-stack" id="simResults" aria-live="polite"></div>
      </div>`;

    $$("#view-simulator .chip").forEach(b => b.addEventListener("click", () => {
      appState.calcId = b.dataset.calc; renderSimulator();
    }));

    const form = $("#simForm");
    form.addEventListener("input", (e) => {
      const k = e.target.name; if (!k) return;
      vals[k] = e.target.value;
      recalc(calc, vals, e.target.name);
    });
    // money fields: format with commas on blur
    $$("#simForm input[data-type='money']").forEach(inp => inp.addEventListener("blur", () => {
      const n = IRME.parseNum(inp.value);
      if (!Number.isNaN(n)) { inp.value = n.toLocaleString("en-US", { maximumFractionDigits: 2 }); vals[inp.name] = inp.value; }
    }));
    $("#btnReset").addEventListener("click", () => {
      delete userInputs[calc.id]; renderSimulator(); toast("Inputs reset to workbook defaults");
    });
    $("#btnSave").addEventListener("click", () => saveScenario(calc, vals));

    recalc(calc, vals);
  }

  function fieldHTML(f, val) {
    const err = validationErrors[f.key];
    const tip = f.tip ? `<span class="tip" tabindex="0" data-tip="${esc(f.tip)}">?</span>` : "";
    let control;
    if (f.type === "select") {
      control = `<select id="f_${f.key}" name="${f.key}" ${f.required ? "required" : ""} aria-describedby="${err ? "e_" + f.key : ""}">
        ${f.options.map(([v, l]) => `<option value="${v}" ${String(val) === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
    } else {
      control = `<div class="input-wrap ${f.affix ? "has-affix" : ""}">
        <input type="text" inputmode="decimal" id="f_${f.key}" name="${f.key}" value="${esc(val ?? "")}"
          data-type="${f.type}" ${f.required ? "required aria-required='true'" : ""}
          placeholder="${f.required ? "" : "optional"}" aria-invalid="${err ? "true" : "false"}"
          aria-describedby="${err ? "e_" + f.key : ""}">
        ${f.affix ? `<span class="affix">${esc(f.affix)}</span>` : ""}</div>`;
    }
    return `<div class="field ${err ? "invalid" : ""} ${f.span2 ? "span2" : ""}" data-field="${f.key}">
      <label for="f_${f.key}">${esc(f.label)}${tip}</label>${control}
      ${err ? `<span class="field-err" id="e_${f.key}" role="alert">${esc(err)}</span>` :
        (f.required ? "" : `<span class="field-help">Leave blank if not applicable.</span>`)}
    </div>`;
  }

  function recalc(calc, vals, changedKey) {
    const res = IRME.runCalc(calc.id, vals);
    validationErrors = res.errors;
    // update field error states in place (avoid full re-render to keep focus)
    calc.fields.forEach(f => {
      if (f.sectionLabel) return;
      const wrap = $(`[data-field="${f.key}"]`); if (!wrap) return;
      const err = validationErrors[f.key];
      wrap.classList.toggle("invalid", !!err);
      let em = wrap.querySelector(".field-err");
      const input = wrap.querySelector("input,select");
      if (input) input.setAttribute("aria-invalid", err ? "true" : "false");
      if (err) {
        if (!em) { em = document.createElement("span"); em.className = "field-err"; em.setAttribute("role", "alert"); wrap.appendChild(em); }
        em.id = "e_" + f.key; em.textContent = err;
      } else if (em) em.remove();
    });

    const target = $("#simResults");
    if (!res.ok) {
      calculationResults = null;
      const msgs = Object.entries(validationErrors).map(([k, m]) => {
        const fd = calc.fields.find(f => f.key === k);
        return `<li><strong>${esc(fd ? fd.label : k)}:</strong> ${esc(m)}</li>`;
      }).join("");
      target.innerHTML = `
        <div class="card">
          <div class="alert a-error" role="alert">
            <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.5"/></svg>
            <div><strong>Fix the inputs to calculate.</strong>
              <ul style="margin:6px 0 0; padding-left:18px">${msgs}</ul></div>
          </div>
          <div class="empty"><svg viewBox="0 0 24 24"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3"/></svg>
            <h3>Results appear here</h3><p>Once every required field is valid, results recalculate live as you type.</p></div>
        </div>`;
      return;
    }
    calculationResults = res.output;
    if (changedKey === undefined) audit(`Calculated ${calc.title}`);
    target.innerHTML = renderResults(calc, res.output);
  }

  function renderResults(calc, out) {
    const headCards = out.headline.map(h => `
      <div class="result-card">
        <div class="result-head">
          <div><div class="result-label">${esc(h.label)}</div>
            <div class="result-value ${h.tone || ""}">${esc(h.value)}</div>
            ${h.note ? `<div class="result-note">${esc(h.note)}</div>` : ""}</div>
        </div>
      </div>`).join("");

    const rows = out.rows && out.rows.length ? `
      <div class="result-card">
        <div class="result-label" style="margin-bottom:4px">Breakdown</div>
        <div class="subrows">${out.rows.map(r => `<div class="subrow"><span class="k">${esc(r.k)}</span><span class="v">${esc(r.v)}</span></div>`).join("")}</div>
        ${barsHTML(out.bars)}
      </div>` : (out.bars ? `<div class="result-card">${barsHTML(out.bars)}</div>` : "");

    const warns = out.warnings.map(w => `
      <div class="alert a-warn"><svg viewBox="0 0 24 24"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 17.5v.5"/></svg><div>${esc(w)}</div></div>`).join("");
    const assumes = out.assumptions.map(a => `
      <div class="alert a-assume"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 114 2c-.8.6-1.5 1-1.5 2"/><path d="M12 16.5v.5"/></svg><div><strong>Assumption required.</strong> ${esc(a)}</div></div>`).join("");

    const trace = `
      <details class="trace">
        <summary><svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>How this was calculated — rule-by-rule trace</summary>
        <div class="trace-body">
          ${out.trace.map(t => {
            const rule = IRME.RULES[t.rule];
            return `<div class="trace-step">
              <div class="trace-rule">${esc(rule.name)}<span class="rid">${esc(t.rule)}</span></div>
              <div class="trace-formula">${esc(rule.formula)}</div>
              <div class="trace-sub">→ ${esc(t.substitution)}</div>
              <div class="trace-res">= ${esc(t.result)}</div>
              <div class="trace-explain">${esc(t.explain)} <em>(${esc(rule.source)})</em></div>
            </div>`;
          }).join("")}
        </div>
      </details>`;

    return warns + assumes + headCards + rows +
      `<div class="result-card">${trace}
        <div class="sticky-actions no-print" style="position:static; background:none; padding-top:14px">
          <button class="btn btn-ghost btn-sm" id="btnCopySum"><svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/></svg>Copy summary</button>
        </div>
      </div>`;
  }

  function barsHTML(bars) {
    if (!bars || !bars.length) return "";
    const max = Math.max(...bars.map(b => Math.abs(b.value)), 1e-9);
    return `<div class="bars" role="img" aria-label="Comparison of values">
      ${bars.map(b => `<div class="bar-row"><span class="bl">${esc(b.label)}</span>
        <span class="bar-track"><span class="bar-fill ${b.tone || ""}" style="width:${Math.max(2, Math.abs(b.value) / max * 100)}%"></span></span>
        <span class="bv">${esc(b.fmt)}</span></div>`).join("")}</div>`;
  }

  // copy-summary (event delegation: results re-render often)
  document.addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest("#btnCopySum")) {
      const calc = IRME.getCalc(appState.calcId);
      copyText(buildSummary(calc, calculationResults));
    }
  });

  function buildSummary(calc, out) {
    if (!out) return "No calculation available.";
    const lines = [
      `INTEREST RATE ENGINE — ${calc.title}`,
      `Source: ${calc.sourceTab}`, "",
      ...out.headline.map(h => `${h.label}: ${h.value}${h.note ? "  (" + h.note + ")" : ""}`),
      ...(out.rows && out.rows.length ? ["", "Breakdown:", ...out.rows.map(r => `  ${r.k}: ${r.v}`)] : []),
      ...(out.assumptions.length ? ["", "Assumption flags:", ...out.assumptions.map(a => "  • " + a)] : []),
      ...(out.warnings.length ? ["", "Warnings:", ...out.warnings.map(w => "  • " + w)] : []),
      "", "Figures are illustrative; defaults are documented workbook placeholders, not pricing recommendations."
    ];
    return lines.join("\n");
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast("Summary copied"), () => fallbackCopy(text));
    } else fallbackCopy(text);
    audit("Copied executive summary");
  }
  function fallbackCopy(text) {
    const ta = document.createElement("textarea"); ta.value = text;
    ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta);
    ta.select(); try { document.execCommand("copy"); toast("Summary copied"); } catch { toast("Copy not supported — select the text manually"); }
    ta.remove();
  }

  /* ------------------------------ scenarios ------------------------------ */
  function saveScenario(calc, vals) {
    const res = IRME.runCalc(calc.id, vals);
    if (!res.ok) { toast("Fix validation issues before saving"); return; }
    const name = prompt("Scenario name:", `${calc.title} — ${new Date().toLocaleDateString()}`);
    if (name === null) return;
    scenarios.unshift({
      id: "scn_" + Date.now(), name: name.trim() || calc.title, calcId: calc.id, calcTitle: calc.title,
      inputs: { ...vals },
      summary: res.output.headline.map(h => ({ label: h.label, value: h.value })),
      assumptions: res.output.assumptions, ts: Date.now()
    });
    persistScenarios(); audit(`Saved scenario "${name}"`); toast("Scenario saved");
  }

  function renderScenarios() {
    const root = $("#view-scenarios");
    if (scenarios.length === 0) {
      root.innerHTML = `<div class="card"><div class="empty">
        <svg viewBox="0 0 24 24"><path d="M12 3l8 4-8 4-8-4 8-4z"/><path d="M4 11l8 4 8-4"/><path d="M4 15l8 4 8-4"/></svg>
        <h3>No scenarios yet</h3>
        <p>Run a calculator and choose "Save as scenario". Scenarios live in this browser's local storage — nothing leaves your device.</p>
        <button class="btn btn-primary" data-view="simulator">Open the simulator</button></div></div>`;
      $("[data-view]", root).addEventListener("click", () => navigate("simulator"));
      return;
    }
    const cmp = appState.compareIds;
    root.innerHTML = `
      <div class="card">
        <h3 class="card-title">Saved scenarios</h3>
        <p class="card-sub">Tick two or more scenarios of the same calculator to compare. Stored locally; use "Clear all" to wipe.</p>
        ${scenarios.map(s => `
          <div class="scn-row">
            <input type="checkbox" class="scn-check" data-id="${s.id}" ${cmp.includes(s.id) ? "checked" : ""} aria-label="Select ${esc(s.name)} for comparison">
            <div class="scn-main">
              <div class="scn-name">${esc(s.name)}</div>
              <div class="scn-meta">${esc(s.calcTitle)} · ${new Date(s.ts).toLocaleString()} · ${s.summary.map(x => esc(x.label) + " " + esc(x.value)).join("  ·  ")}</div>
            </div>
            <div class="scn-acts">
              <button class="btn btn-ghost btn-sm" data-act="load" data-id="${s.id}">Open</button>
              <button class="btn btn-ghost btn-sm" data-act="dup" data-id="${s.id}">Duplicate</button>
              <button class="btn btn-ghost btn-sm" data-act="json" data-id="${s.id}">JSON</button>
              <button class="btn btn-danger btn-sm" data-act="del" data-id="${s.id}">Delete</button>
            </div>
          </div>`).join("")}
        <div class="sticky-actions" style="position:static; background:none">
          <button class="btn btn-ghost btn-sm" id="btnExportAllJson">Export all (JSON)</button>
          <button class="btn btn-ghost btn-sm" id="btnExportAllCsv">Export all (CSV)</button>
          <button class="btn btn-danger btn-sm" id="btnClearAll">Clear all local data</button>
        </div>
      </div>
      <div id="compareZone"></div>`;

    $$(".scn-check", root).forEach(c => c.addEventListener("change", () => {
      const id = c.dataset.id;
      const cur = appState.compareIds;
      appState.compareIds = c.checked ? [...cur.filter(x => x !== id), id] : cur.filter(x => x !== id);
      renderCompare();
    }));
    $$("[data-act]", root).forEach(b => b.addEventListener("click", () => {
      const s = scenarios.find(x => x.id === b.dataset.id); if (!s) return;
      const act = b.dataset.act;
      if (act === "load") { appState.calcId = s.calcId; userInputs[s.calcId] = { ...s.inputs }; navigate("simulator"); audit(`Opened scenario "${s.name}"`); }
      if (act === "dup") { scenarios.unshift({ ...s, id: "scn_" + Date.now(), name: s.name + " (copy)", ts: Date.now() }); persistScenarios(); renderScenarios(); toast("Scenario duplicated"); audit(`Duplicated "${s.name}"`); }
      if (act === "del") { scenarios = scenarios.filter(x => x.id !== s.id); appState.compareIds = appState.compareIds.filter(x => x !== s.id); persistScenarios(); renderScenarios(); toast("Scenario deleted"); }
      if (act === "json") { download(`${slug(s.name)}.json`, JSON.stringify(s, null, 2), "application/json"); audit(`Exported "${s.name}" as JSON`); }
    }));
    $("#btnExportAllJson").addEventListener("click", () => { download("scenarios.json", JSON.stringify(scenarios, null, 2), "application/json"); audit("Exported all scenarios (JSON)"); });
    $("#btnExportAllCsv").addEventListener("click", () => { download("scenarios.csv", scenariosCSV(scenarios), "text/csv"); audit("Exported all scenarios (CSV)"); });
    $("#btnClearAll").addEventListener("click", () => {
      if (confirm("Delete all saved scenarios from this browser?")) {
        scenarios = []; appState.compareIds = []; persistScenarios(); renderScenarios(); toast("Local data cleared"); audit("Cleared all local data");
      }
    });
    renderCompare();
  }

  function renderCompare() {
    const zone = $("#compareZone"); if (!zone) return;
    const sel = scenarios.filter(s => appState.compareIds.includes(s.id));
    if (sel.length < 2) {
      zone.innerHTML = sel.length === 1 ? `<div class="card"><div class="alert a-info">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/></svg>
        <div>Select one more scenario of the same calculator to compare side by side.</div></div></div>` : "";
      return;
    }
    const calcIds = new Set(sel.map(s => s.calcId));
    if (calcIds.size > 1) {
      zone.innerHTML = `<div class="card"><div class="alert a-warn">
        <svg viewBox="0 0 24 24"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 17.5v.5"/></svg>
        <div><strong>Different calculators selected.</strong> Comparison needs scenarios of the same calculator so inputs and results line up.</div></div></div>`;
      return;
    }
    const calc = IRME.getCalc(sel[0].calcId);
    const fieldDefs = calc.fields.filter(f => !f.sectionLabel);
    const results = sel.map(s => IRME.runCalc(s.calcId, s.inputs));
    const headLabels = results[0].ok ? results[0].output.headline.map(h => h.label) : [];
    zone.innerHTML = `
      <div class="card">
        <h3 class="card-title">Comparison — ${esc(calc.title)}</h3>
        <p class="card-sub">Inputs first, then headline results for each saved scenario.</p>
        <div class="tbl-wrap"><table>
          <thead><tr><th>Field</th>${sel.map(s => `<th class="r">${esc(s.name)}</th>`).join("")}</tr></thead>
          <tbody>
            ${fieldDefs.map(f => `<tr><td>${esc(f.label)}</td>${sel.map(s => `<td class="r"><span class="mono">${esc(s.inputs[f.key] ?? "—")}</span></td>`).join("")}</tr>`).join("")}
            ${headLabels.map((lab, i) => `<tr><td><strong>${esc(lab)}</strong></td>${results.map(r => `<td class="r"><strong>${r.ok ? esc(r.output.headline[i].value) : "—"}</strong></td>`).join("")}</tr>`).join("")}
          </tbody>
        </table></div>
      </div>`;
  }

  /* ------------------------------ reports ------------------------------ */
  function renderReports() {
    const root = $("#view-reports");
    const calc = IRME.getCalc(appState.calcId);
    const vals = getInputs(calc);
    const res = IRME.runCalc(calc.id, vals);
    root.innerHTML = `
      <div class="card no-print">
        <h3 class="card-title">Reports &amp; exports</h3>
        <p class="card-sub">The report below reflects the active calculator (<strong>${esc(calc.title)}</strong>) and its current inputs. Switch calculators in the Simulator to change it.</p>
        <div class="save-bar">
          <button class="btn btn-primary btn-sm" id="repPrint"><svg viewBox="0 0 24 24"><path d="M7 8V4h10v4"/><rect x="5" y="8" width="14" height="8" rx="1.5"/><path d="M7 14h10v6H7z"/></svg>Print report</button>
          <button class="btn btn-ghost btn-sm" id="repCsv">Export CSV</button>
          <button class="btn btn-ghost btn-sm" id="repJson">Export JSON</button>
          <button class="btn btn-ghost btn-sm" id="repCopy">Copy summary</button>
        </div>
        ${res.ok ? "" : `<div class="alert a-error" style="margin-top:12px" role="alert">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.5"/></svg>
          <div><strong>The active calculator has validation issues.</strong> Resolve them in the Simulator to generate the report.</div></div>`}
      </div>
      ${res.ok ? reportDocHTML(calc, vals, res.output) : ""}`;
    $("#repPrint").addEventListener("click", () => { audit("Printed report"); window.print(); });
    $("#repCsv").addEventListener("click", () => { if (res.ok) { download(`${calc.id}-report.csv`, reportCSV(calc, vals, res.output), "text/csv"); audit("Exported report CSV"); } });
    $("#repJson").addEventListener("click", () => { if (res.ok) { download(`${calc.id}-report.json`, JSON.stringify({ calculator: calc.title, source: calc.sourceTab, inputs: vals, results: res.output.headline, breakdown: res.output.rows, assumptions: res.output.assumptions, warnings: res.output.warnings, generated: new Date().toISOString() }, null, 2), "application/json"); audit("Exported report JSON"); } });
    $("#repCopy").addEventListener("click", () => { if (res.ok) copyText(buildSummary(calc, res.output)); });
  }

  function reportDocHTML(calc, vals, out) {
    const fieldDefs = calc.fields.filter(f => !f.sectionLabel);
    return `
      <div class="report-doc">
        <span class="eyebrow">Interest rate management engine · calculation report</span>
        <h2>${esc(calc.title)}</h2>
        <p class="rep-sub">${esc(calc.sourceTab)} · generated ${new Date().toLocaleString()}</p>
        <div class="rep-block"><h3>Executive summary</h3>
          ${out.headline.map(h => `<div class="subrow"><span class="k">${esc(h.label)}${h.note ? ` — ${esc(h.note)}` : ""}</span><span class="v">${esc(h.value)}</span></div>`).join("")}
        </div>
        <div class="rep-block"><h3>Inputs used</h3>
          ${fieldDefs.map(f => `<div class="subrow"><span class="k">${esc(f.label)}</span><span class="v mono">${esc(String(vals[f.key] ?? "—") || "—")}</span></div>`).join("")}
        </div>
        ${out.rows && out.rows.length ? `<div class="rep-block"><h3>Breakdown</h3>
          ${out.rows.map(r => `<div class="subrow"><span class="k">${esc(r.k)}</span><span class="v">${esc(r.v)}</span></div>`).join("")}</div>` : ""}
        ${out.assumptions.length ? `<div class="rep-block"><h3>Assumption flags</h3>
          ${out.assumptions.map(a => `<p style="font-size:13px">• ${esc(a)}</p>`).join("")}</div>` : ""}
        <div class="rep-block"><h3>Rule trace</h3>
          ${out.trace.map(t => { const r = IRME.RULES[t.rule]; return `
            <div style="margin-bottom:10px; font-size:12.5px">
              <strong>${esc(r.name)}</strong> <span class="mono" style="color:var(--copper)">[${esc(t.rule)}]</span><br>
              <span class="mono" style="color:var(--slate)">${esc(r.formula)}</span><br>
              <span class="mono">→ ${esc(t.substitution)} = <strong>${esc(t.result)}</strong></span></div>`; }).join("")}
        </div>
        <p style="font-size:11.5px; color:var(--slate); margin-top:18px">Figures are illustrative and derived only from the inputs above and the rules of the consolidated master document &amp; workbook. Defaults are documented placeholders, not pricing recommendations.</p>
      </div>`;
  }

  /* ------------------------------ exports ------------------------------ */
  const csvCell = (v) => `"${String(v).replace(/"/g, '""')}"`;
  function reportCSV(calc, vals, out) {
    const rows = [["Section", "Item", "Value"]];
    calc.fields.filter(f => !f.sectionLabel).forEach(f => rows.push(["Input", f.label, vals[f.key] ?? ""]));
    out.headline.forEach(h => rows.push(["Result", h.label, h.value]));
    (out.rows || []).forEach(r => rows.push(["Breakdown", r.k, r.v]));
    out.assumptions.forEach(a => rows.push(["Assumption", "Flag", a]));
    out.warnings.forEach(w => rows.push(["Warning", "Flag", w]));
    return rows.map(r => r.map(csvCell).join(",")).join("\r\n");
  }
  function scenariosCSV(list) {
    const rows = [["Scenario", "Calculator", "Saved", "Type", "Item", "Value"]];
    list.forEach(s => {
      Object.entries(s.inputs).forEach(([k, v]) => rows.push([s.name, s.calcTitle, new Date(s.ts).toISOString(), "Input", k, v]));
      s.summary.forEach(h => rows.push([s.name, s.calcTitle, new Date(s.ts).toISOString(), "Result", h.label, h.value]));
    });
    return rows.map(r => r.map(csvCell).join(",")).join("\r\n");
  }
  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime + ";charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 800);
    toast("Download started");
  }
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "scenario";

  /* ------------------------------ help / methodology ------------------------------ */
  function renderHelp() {
    const rules = Object.entries(IRME.RULES);
    $("#view-help").innerHTML = `
      <div class="card">
        <h3 class="card-title">How to use this application</h3>
        <p class="card-sub">Five steps from input to exported report.</p>
        ${[
          ["Pick a calculator", "Open the Simulator and choose one of the eight calculators — each mirrors a tab of the engine workbook."],
          ["Adjust the inputs", "Defaults are the workbook's documented placeholders. Money fields take commas; percent fields are entered as percentages (5 = 5%). Results recalculate live."],
          ["Read the trace", "Expand \u201CHow this was calculated\u201D under any result to see the rule, the exact substitution, the result and a plain-English explanation — with the source citation."],
          ["Save and compare", "Save the state as a named scenario (stored only in this browser), duplicate it, tweak, and compare scenarios of the same calculator side by side."],
          ["Export", "From Reports: print a clean report, export CSV or JSON, or copy an executive summary built strictly from your inputs and the calculated results."]
        ].map((s, i) => `<div class="help-step"><span class="help-n">${i + 1}</span><p><span class="t">${esc(s[0])}.</span> ${esc(s[1])}</p></div>`).join("")}
      </div>

      <div class="card">
        <h3 class="card-title">Business rule inventory</h3>
        <p class="card-sub">Every rule the engine applies, with its canonical formula and source. Trace steps in results cite these ids.</p>
        <div class="tbl-wrap"><table>
          <thead><tr><th>Rule id</th><th>Name</th><th>Formula</th><th>Source</th></tr></thead>
          <tbody>${rules.map(([id, r]) => `<tr>
            <td><span class="mono" style="color:var(--copper)">${esc(id)}</span></td>
            <td>${esc(r.name)}</td><td><span class="mono">${esc(r.formula)}</span></td>
            <td style="color:var(--slate)">${esc(r.source)}</td></tr>`).join("")}</tbody>
        </table></div>
      </div>

      <div class="grid grid-2">
        <div class="card">
          <h3 class="card-title">Assumptions</h3>
          <ul style="padding-left:18px; font-size:13.5px; margin:0">
            ${assumptions.map(a => `<li style="margin-bottom:8px">${esc(a)}</li>`).join("")}
            <li style="margin-bottom:8px">Open design decisions from Master §39 (benchmark families, Act/Act sub-variants, holds in available balance, pool allocation method, negative benchmarks/floors, FTP &amp; effective-interest integration, per-index compounding conventions) are surfaced as in-context "Assumption required" flags wherever they bind.</li>
          </ul>
        </div>
        <div class="card">
          <h3 class="card-title">Limitations</h3>
          <ul style="padding-left:18px; font-size:13.5px; margin:0">
            <li style="margin-bottom:8px"><strong>30/360</strong> day-count is documented in the master (§5) but needs date-based month logic; this simulator implements the three day-based conventions of Workbook 02.</li>
            <li style="margin-bottom:8px"><strong>Net-negative pools</strong>: the source specifies pooled economics only for a net-positive pool; the app flags rather than computes the negative case (Master §39.4).</li>
            <li style="margin-bottom:8px"><strong>Lookback / lockout / observation-shift</strong> RFR conventions are described in the master (§8) but no worked parameterisation is given; the compounded-in-arrears core is implemented and the conventions are noted in the trace.</li>
            <li style="margin-bottom:8px">This is a simulator of the documented rules — not a system of record. No data leaves the browser.</li>
          </ul>
        </div>
      </div>`;
  }

  /* ------------------------------ boot ------------------------------ */
  applyTheme();
  navigate("overview");
})();
