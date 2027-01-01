import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { scopeFor, type JurisdictionScope } from "@/lib/db/rls";
import { isOk, type Reading } from "@/lib/oversight/reading";
import {
  childLevelFor,
  getChildBreakdown,
  type BreakdownRow,
  type ChildBreakdown,
} from "@/lib/oversight/breakdown";
import { getTeacherCpd, type StatusRate, type StatusValue } from "@/lib/oversight/cpd";
import { BreakdownTable } from "@/components/oversight/breakdown-table";
import { CpdPanel, ABSENT_NTC_TITLE } from "@/components/oversight/cpd-visuals";
import { breakdownChrome } from "@/components/oversight/tier-chrome";
import {
  SMALL_CELL_THRESHOLD,
  SMALL_ENTITY_DISCLOSURE_TITLE,
  entityHeadcountDisclosesIndividual,
} from "@/lib/oversight/suppression";
import { JUR, OFFICER, PERIOD_ID_EXAM_COHORT } from "./fixtures/ids";
import {
  adminAnalytics,
  districtOfficer,
  nationalOfficer,
  officerFixture,
} from "./helpers";

/**
 * QA GATE — SMALL-ENTITY (sex='ALL') WITHHOLDING ON THE CPD/PLC SURFACES.
 *
 * The owner's answer to suppression.ts's open question: a sex='ALL' PER-TEACHER figure whose
 * denominator is one entity's own teacher headcount ("0 of 1 teachers met the national CPD
 * requirement") is as individually attributable at a 1–4-teacher school as a sexed cell is, so it is
 * WITHHELD below `SMALL_CELL_THRESHOLD`. This file is the gate for that rule across BOTH consumers —
 * the breakdown table's two CPD cells and the `getTeacherCpd` panel — and it is adversarial about the
 * six ways the rule could be wrong while still looking right in a screenshot:
 *
 *  1. THE BOUNDARY. A 4-teacher and a 5-teacher school sit side by side in ONE district on the SAME
 *     read, so an off-by-one (`<=` instead of `<`) changes exactly one cell and this file sees it.
 *  2. THE TWO DENOMINATORS ARE INDEPENDENT. One school has a 2-teacher TERM roll and a 40-teacher
 *     ANNUAL roll; another has the reverse. A rule keyed on the wrong headcount (or on one headcount
 *     for both cells) withholds the wrong cell on both of them.
 *  3. "WITHHELD" IS NOT "ABSENT". A NULL denominator, an ANNUAL-row-less school and the ⚠ SOURCING
 *     GATE all sit in the SAME district beside the withheld cells. Every one of them must keep its
 *     own data-absence sentence: relabelling "we cannot see it" as "withheld to protect individuals"
 *     is a lie about the data, and the privacy title is the ONLY one of the four that implies the
 *     figure exists.
 *  4. ⚠ THE MAKE-OR-BREAK (AC-12/13). Withholding is PRESENTATION. The row's numerator and
 *     denominator must stay on the row, so `breakdown.ts`'s Σchildren ≡ total guard still passes and
 *     the read does NOT degrade to `unavailable` — and the TOTAL row's figure must still include the
 *     withheld schools. The sharpest case is the `PAIR` period below, where the total row prints a
 *     figure derived ENTIRELY from two rows that are themselves withheld.
 *  5. THE PANEL IS KEYED ON ITS OWN AGGREGATE, not on its children's. A subtree of two 3-teacher
 *     schools is a 6-teacher subtree: the panel publishes, the child cells do not.
 *  6. NOTHING ELSE MOVES. The school counts, both statutory scalars, the PLC-target count and every
 *     non-CPD column render identically at a 4-teacher school and at a 500-teacher one.
 *
 * FIXTURE DISCIPLINE: six OWN dim_period rows, no own jurisdictions, PLC rows only on this file's
 * periods, everything removed in `afterAll` — so tests/rls-tier-matrix.test.ts's global counts and
 * every other file's reads stay true under `fileParallelism: false`.
 */

/* ══════════════════════════════════════ the fixture ══════════════════════════════════════════════ */

/** The MIXED district: 4-vs-5 boundary, both independence cases, and all three data-absences. */
const S_TERM = "20000000-0000-4000-8000-00000000e101";
const S_ANNUAL = "20000000-0000-4000-8000-00000000e102";
/** ONE 4-teacher school and nothing else — a subtree whose OWN aggregate is below the threshold. */
const T_TERM = "20000000-0000-4000-8000-00000000e103";
const T_ANNUAL = "20000000-0000-4000-8000-00000000e104";
/** TWO 3-teacher schools — every CHILD below the threshold, the SUBTREE (6) above it. */
const P_TERM = "20000000-0000-4000-8000-00000000e105";
const P_ANNUAL = "20000000-0000-4000-8000-00000000e106";
/** ONE 4-teacher school with the ⚠ SOURCING GATE closed — small AND unsourced, in one subtree. */
const G_TERM = "20000000-0000-4000-8000-00000000e107";
const G_ANNUAL = "20000000-0000-4000-8000-00000000e108";
/**
 * F1 — the two cuts gated INDEPENDENTLY at the PANEL. A subtree whose aggregate TERM roll is below the
 * threshold but whose ANNUAL roll is far above it (and, on H, the exact reverse). The panel must
 * withhold only the cut whose own headcount is small, or it would disclose a per-teacher TERM figure
 * ("1 of 2 take part in a PLC") that the breakdown table withholds — the contradiction QA found.
 */
const F_TERM = "20000000-0000-4000-8000-00000000e109"; // TERM roll 2
const F_ANNUAL = "20000000-0000-4000-8000-00000000e10a"; // ANNUAL roll 40
const H_TERM = "20000000-0000-4000-8000-00000000e10b"; // TERM roll 40
const H_ANNUAL = "20000000-0000-4000-8000-00000000e10c"; // ANNUAL roll 3

const PERIODS = [
  S_TERM,
  S_ANNUAL,
  T_TERM,
  T_ANNUAL,
  P_TERM,
  P_ANNUAL,
  G_TERM,
  G_ANNUAL,
  F_TERM,
  F_ANNUAL,
  H_TERM,
  H_ANNUAL,
];

/** 400 teachers — the anchor that keeps the district's own aggregate far above the threshold. */
const BIG = { id: JUR.schoolPublicNoConsent, name: "Amenfiman SHS" } as const;
/** ⚠ FOUR teachers on BOTH cuts — the low side of the boundary. Both cells withheld. */
const FOUR = { id: JUR.schoolPublicConsented, name: "Asankrangwa SHS" } as const;
/** ⚠ FIVE teachers on BOTH cuts — exactly the threshold, so BOTH cells publish, as before. */
const FIVE = { id: JUR.schoolPrivateConsented, name: "St. Monica Mission SHS" } as const;
/** 2-teacher TERM roll, 40-teacher ANNUAL roll: coverage withheld, compliance published. */
const TERM_SMALL = { id: JUR.schoolPublicStale, name: "Wassa Akropong JHS" } as const;
/** The reverse: 40-teacher TERM roll, 3-teacher ANNUAL roll. Coverage published, compliance not. */
const ANNUAL_SMALL = { id: JUR.schoolPublicRevoked, name: "Manso Amenfi JHS" } as const;
/** NULL headcount on BOTH cuts with a real numerator — a DATA ABSENCE, never "withheld". */
const NULL_DEN = {
  id: JUR.schoolUnknownOwnership,
  name: "Nkwanta Community JHS",
} as const;
/** 3 teachers and a NULL threshold — the ⚠ SOURCING GATE must win over the privacy rule. */
const UNSOURCED = { id: JUR.schoolPrivateNoConsent, name: "Bethel Academy" } as const;
/** 1 teacher, NONE in a PLC (a measured 0%), and no ANNUAL row at all. */
const NO_ANNUAL = {
  id: JUR.schoolUnmappedOperational,
  name: "Diaso Community JHS",
} as const;
/** In the OTHER district, and itself tiny — an RLS leak is identifiable BY VALUE. */
const OTHER = { id: JUR.schoolOutsideSubtree, name: "Takoradi SHS" } as const;

/** TERM cut on `S_TERM`: [teacher_headcount, teachers_in_plc]. `null` headcount = a data absence. */
const S_TERM_ROWS: { id: string; hc: number | null; inPlc: number | null }[] = [
  { id: BIG.id, hc: 400, inPlc: 360 },
  { id: FOUR.id, hc: 4, inPlc: 2 },
  { id: FIVE.id, hc: 5, inPlc: 2 },
  { id: TERM_SMALL.id, hc: 2, inPlc: 1 },
  { id: ANNUAL_SMALL.id, hc: 40, inPlc: 20 },
  { id: NULL_DEN.id, hc: null, inPlc: 1 },
  { id: UNSOURCED.id, hc: 3, inPlc: 1 },
  { id: NO_ANNUAL.id, hc: 1, inPlc: 0 }, // a MEASURED 0% at a 1-teacher school
  { id: OTHER.id, hc: 3, inPlc: 3 }, // the other district
];

/** ANNUAL cut on `S_ANNUAL`: [teacher_headcount, teachers_meeting_cpd_threshold]. */
const S_ANNUAL_ROWS: { id: string; hc: number | null; thr: number | null }[] = [
  { id: BIG.id, hc: 500, thr: 300 },
  { id: FOUR.id, hc: 4, thr: 1 },
  { id: FIVE.id, hc: 5, thr: 1 },
  { id: TERM_SMALL.id, hc: 40, thr: 10 },
  { id: ANNUAL_SMALL.id, hc: 3, thr: 1 },
  { id: NULL_DEN.id, hc: null, thr: 1 },
  { id: UNSOURCED.id, hc: 3, thr: null }, // ⚠ the SOURCING GATE, at a 3-teacher school
  { id: OTHER.id, hc: 3, thr: 3 },
  // NO_ANNUAL deliberately has no row here at all.
];

/**
 * The district's honest figures, and the WRONG answers the two defects this file hunts would print.
 * Every withheld school still contributes to Σnum and Σden — that is AC-13, stated as arithmetic.
 */
const D = {
  inPlc: 360 + 2 + 2 + 1 + 20 + 1 + 1 + 0, // 387
  termHeadcount: 400 + 4 + 5 + 2 + 40 + 3 + 1, // 455 (the NULL headcount is not a 0)
  coverage: 387 / 455, // 85.1%
  /** What the total would print if withholding had dropped the withheld rows' components. */
  coverageDroppingWithheld: (360 + 2 + 20) / (400 + 5 + 40), // 85.8%
  threshold: 300 + 1 + 1 + 10 + 1 + 1, // 314
  annualHeadcount: 500 + 4 + 5 + 40 + 3 + 3, // 555
  compliance: 314 / 555, // 56.6%
  complianceDroppingWithheld: (300 + 1 + 10) / (500 + 5 + 40), // 57.1%
} as const;

let owner: postgres.Sql;

const districtScope = scopeFor(districtOfficer);
const nationalScope = scopeFor(nationalOfficer);
const regionScope: JurisdictionScope = scopeFor(
  officerFixture({
    officerId: OFFICER.regionId,
    officerRole: OFFICER.regionRole,
    jurisdictionId: JUR.region,
    level: "REGION",
  }),
);

/**
 * One TERM row, sex='ALL'. The STORED `plc_participation_rate` is planted at 99.00 — a value that
 * matches nothing — so "the surface never reads the stored rate" stays a catchable claim here too.
 */
async function plantTerm(
  periodId: string,
  id: string,
  hc: number | null,
  inPlc: number | null,
  sessions: { held: number; expected: number } = { held: 3, expected: 4 },
  attendance: { events: number; expected: number } = { events: 6, expected: 8 },
): Promise<void> {
  await owner`
    insert into fact_plc_participation
      (jurisdiction_id, period_id, sex, schools_running_plc_count, teacher_headcount,
       sessions_held, sessions_expected, attendance_events, attendance_expected,
       plc_participation_rate, teachers_in_plc, source, as_of_date)
    values
      (${id}::uuid, ${periodId}::uuid, 'ALL'::ov_sex, 1, ${hc},
       ${sessions.held}, ${sessions.expected}, ${attendance.events}, ${attendance.expected},
       99.00, ${inPlc}, 'OPERATIONAL_AGG', now())
  `;
}

/**
 * One ANNUAL row, sex='ALL'. The NTC columns are populated (the demo state) unless `thr` is null, in
 * which case the whole NTC set is left NULL — the ⚠ SOURCING GATE, never a 0.
 */
async function plantAnnual(
  periodId: string,
  id: string,
  hc: number | null,
  thr: number | null,
  points: {
    total: number;
    teachers: number;
    mandatory: number;
    specialised: number;
    recommended: number;
    mandatoryTeachers: number;
    specialisedTeachers: number;
    recommendedTeachers: number;
    plcEarned: number;
    plcEarnedTeachers: number;
  } = {
    total: 100,
    teachers: 4,
    mandatory: 60,
    specialised: 25,
    recommended: 15,
    mandatoryTeachers: 4,
    specialisedTeachers: 2,
    recommendedTeachers: 1,
    plcEarned: 40,
    plcEarnedTeachers: 4,
  },
): Promise<void> {
  const sourced = thr !== null;
  await owner`
    insert into fact_plc_participation
      (jurisdiction_id, period_id, sex, schools_running_plc_count, teacher_headcount,
       cpd_points_total, cpd_points_teacher_count, cpd_points_mean,
       teachers_meeting_cpd_threshold, annual_plc_target, ntc_cpd_target,
       cpd_points_mandatory_total, cpd_points_specialised_total, cpd_points_recommended_total,
       cpd_mandatory_teacher_count, cpd_specialised_teacher_count, cpd_recommended_teacher_count,
       plc_earned_points_total, plc_earned_teacher_count,
       source, as_of_date)
    values
      (${id}::uuid, ${periodId}::uuid, 'ALL'::ov_sex, 1, ${hc},
       ${points.total}, ${points.teachers}, 99.00,
       ${thr}, 8, ${sourced ? 20 : null},
       ${points.mandatory},
       ${sourced ? points.specialised : null}, ${sourced ? points.recommended : null},
       ${points.mandatoryTeachers},
       ${sourced ? points.specialisedTeachers : null},
       ${sourced ? points.recommendedTeachers : null},
       ${points.plcEarned}, ${points.plcEarnedTeachers},
       'OPERATIONAL_AGG', now())
  `;
}

beforeAll(async () => {
  owner = adminAnalytics();

  await owner`
    insert into dim_period (period_id, academic_year, term, period_type, is_current) values
      (${S_TERM}::uuid,   '2013/14', 1,    'TERM',   false),
      (${S_ANNUAL}::uuid, '2013/14', null, 'ANNUAL', false),
      (${T_TERM}::uuid,   '2012/13', 1,    'TERM',   false),
      (${T_ANNUAL}::uuid, '2012/13', null, 'ANNUAL', false),
      (${P_TERM}::uuid,   '2011/12', 1,    'TERM',   false),
      (${P_ANNUAL}::uuid, '2011/12', null, 'ANNUAL', false),
      (${G_TERM}::uuid,   '2010/11', 1,    'TERM',   false),
      (${G_ANNUAL}::uuid, '2010/11', null, 'ANNUAL', false),
      (${F_TERM}::uuid,   '2009/10', 1,    'TERM',   false),
      (${F_ANNUAL}::uuid, '2009/10', null, 'ANNUAL', false),
      (${H_TERM}::uuid,   '2008/09', 1,    'TERM',   false),
      (${H_ANNUAL}::uuid, '2008/09', null, 'ANNUAL', false)
  `;

  for (const r of S_TERM_ROWS) await plantTerm(S_TERM, r.id, r.hc, r.inPlc);
  for (const r of S_ANNUAL_ROWS) await plantAnnual(S_ANNUAL, r.id, r.hc, r.thr);

  // The 4-teacher subtree: ONE school, 4 on roll, 2 in a PLC, 1 meeting the national requirement.
  await plantTerm(T_TERM, FOUR.id, 4, 2);
  await plantAnnual(T_ANNUAL, FOUR.id, 4, 1);

  // The 3+3 subtree: both children below the threshold, the subtree itself above it.
  const PAIR_POINTS = {
    total: 30,
    teachers: 3,
    mandatory: 20,
    specialised: 5,
    recommended: 5,
    mandatoryTeachers: 3,
    specialisedTeachers: 1,
    recommendedTeachers: 1,
    plcEarned: 20,
    plcEarnedTeachers: 2,
  };
  await plantTerm(P_TERM, FOUR.id, 3, 1);
  await plantTerm(P_TERM, FIVE.id, 3, 2);
  await plantAnnual(P_ANNUAL, FOUR.id, 3, 1, PAIR_POINTS);
  await plantAnnual(P_ANNUAL, FIVE.id, 3, 1, PAIR_POINTS);

  // SMALL *AND* UNSOURCED: 4 teachers, and the NTC half of the picture does not exist (`thr = null`
  // closes the whole NTC set). Both rules bite in one panel, on different figures.
  await plantTerm(G_TERM, FOUR.id, 4, 2);
  await plantAnnual(G_ANNUAL, FOUR.id, 4, null);

  // F1 — the two cuts, gated independently, at the PANEL. ONE school each, so the panel aggregate IS
  // that school's roll. F: a 2-teacher TERM roll beside a 40-teacher ANNUAL roll — the TERM figures
  // must be withheld, the ANNUAL ones published. H: the exact reverse.
  const F_POINTS = {
    total: 400,
    teachers: 40,
    mandatory: 300,
    specialised: 60,
    recommended: 40,
    mandatoryTeachers: 38,
    specialisedTeachers: 20,
    recommendedTeachers: 12,
    plcEarned: 260,
    plcEarnedTeachers: 36,
  };
  await plantTerm(F_TERM, FOUR.id, 2, 1); // TERM roll 2 → coverage/participation withheld
  await plantAnnual(F_ANNUAL, FOUR.id, 40, 28, F_POINTS); // ANNUAL roll 40 → compliance published
  await plantTerm(H_TERM, FOUR.id, 40, 22); // TERM roll 40 → coverage/participation published
  await plantAnnual(H_ANNUAL, FOUR.id, 3, 1); // ANNUAL roll 3 → compliance withheld
});

afterAll(async () => {
  await owner`
    delete from fact_plc_participation where period_id in ${owner(PERIODS)}
  `;
  await owner`delete from dim_period where period_id in ${owner(PERIODS)}`;
  await owner.end({ timeout: 5 });
});

/* ══════════════════════════════════════ helpers ══════════════════════════════════════════════════ */

function okValue<T>(reading: Reading<T>): T {
  expect(reading.status).toBe("ok");
  if (!isOk(reading)) throw new Error("expected an `ok` reading, got `unavailable`");
  return reading.value;
}

async function readBreakdown(
  scope: JurisdictionScope,
  termPeriodId: string,
  annualPeriodId: string,
): Promise<ChildBreakdown> {
  return okValue(
    await getChildBreakdown(scope, {
      childLevel: childLevelFor(scope.level),
      termPeriodId,
      examPeriodId: PERIOD_ID_EXAM_COHORT,
      annualPeriodId,
      exam: "WASSCE",
    }),
  );
}

function named(breakdown: ChildBreakdown, name: string): BreakdownRow {
  const found = breakdown.children.find((r) => r.name === name);
  expect(found, `no child row named "${name}"`).toBeDefined();
  return found!;
}

function allRows(breakdown: ChildBreakdown): BreakdownRow[] {
  return breakdown.unattributed === null
    ? breakdown.children
    : [...breakdown.children, breakdown.unattributed];
}

const sumOf = (rows: BreakdownRow[], pick: (r: BreakdownRow) => number | null): number =>
  rows.reduce((acc, r) => acc + (pick(r) ?? 0), 0);

const ROOT = process.cwd();

/** Comments stripped, strings kept — the house idiom for a static check over shipped code. */
function readCode(file: string): string {
  return readFileSync(join(ROOT, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .filter((line) => !/^\s*--/.test(line))
    .join("\n");
}

/** A fully-null `BreakdownRow`, so a render test states only the fields it is about. */
function row(fields: Partial<BreakdownRow>): BreakdownRow {
  return {
    childId: null,
    name: null,
    enrolment: null,
    schoolsFiling: null,
    candidates: null,
    qualified: null,
    wassceRate: null,
    schoolsReporting: null,
    schoolsRegistered: null,
    coverageRatio: null,
    ptr: null,
    staffEnrolment: null,
    teachers: null,
    presentDays: null,
    enrolledDays: null,
    attendanceRate: null,
    femaleEnrolment: null,
    girlsShare: null,
    postsEstablished: null,
    vacancyShortage: null,
    vacancySurplus: null,
    vacancyNet: null,
    vacancyRate: null,
    schoolsWithEstablishment: null,
    plcInPlc: null,
    plcTermHeadcount: null,
    plcCoverage: null,
    plcThreshold: null,
    plcAnnualHeadcount: null,
    plcThresholdRows: 0,
    plcAnnualRows: 0,
    cpdCompliance: null,
    ...fields,
  };
}

function renderTable(
  rows: BreakdownRow[],
  level: "NATIONAL" | "REGION" | "DISTRICT" = "DISTRICT",
  total: BreakdownRow = row({}),
): string {
  return renderToStaticMarkup(
    createElement(BreakdownTable, {
      ntcProvenance: "DEMO" as const,
      chrome: breakdownChrome(level, level === "DISTRICT" ? "Wassa Amenfi West" : null),
      homeId: null,
      breakdown: {
        childLevel: "SCHOOL",
        children: rows,
        unattributed: null,
        total,
        hasCoverage: false,
      } satisfies ChildBreakdown,
    }),
  );
}

function renderLive(breakdown: ChildBreakdown, level: "DISTRICT" | "REGION"): string {
  return renderToStaticMarkup(
    createElement(BreakdownTable, {
      ntcProvenance: "DEMO" as const,
      chrome: breakdownChrome(level, level === "DISTRICT" ? "Wassa Amenfi West" : null),
      homeId: null,
      breakdown,
    }),
  );
}

/** A school row carrying BOTH cells' data, so one cell's rule cannot be read off the other's. */
const schoolRow = (
  name: string,
  termHc: number | null,
  annualHc: number | null,
  extra: Partial<BreakdownRow> = {},
): BreakdownRow =>
  row({
    childId: JUR.schoolPublicConsented,
    name,
    plcInPlc: termHc === null ? null : 1,
    plcTermHeadcount: termHc,
    plcCoverage: termHc === null ? null : 1 / termHc,
    plcThreshold: annualHc === null ? null : 1,
    plcAnnualHeadcount: annualHc,
    plcThresholdRows: annualHc === null ? 0 : 1,
    plcAnnualRows: annualHc === null ? 0 : 1,
    cpdCompliance: annualHc === null ? null : 1 / annualHc,
    ...extra,
  });

/* ═══════════════ 1 · THE SHARED PREDICATE AND ITS COPY (AC-3, AC-5, AC-17) ═══════════════════════ */

describe("the rule is ONE threshold and ONE sentence, both from suppression.ts", () => {
  it("the threshold is SMALL_CELL_THRESHOLD = 5, and 4-vs-5 is where it turns", () => {
    expect(SMALL_CELL_THRESHOLD).toBe(5);
    expect(entityHeadcountDisclosesIndividual(SMALL_CELL_THRESHOLD - 1)).toBe(true);
    expect(entityHeadcountDisclosesIndividual(SMALL_CELL_THRESHOLD)).toBe(false);
    expect(entityHeadcountDisclosesIndividual(SMALL_CELL_THRESHOLD + 1)).toBe(false);
    for (const n of [0, 1, 2, 3, 4])
      expect(entityHeadcountDisclosesIndividual(n)).toBe(true);
    for (const n of [5, 6, 40, 4000])
      expect(entityHeadcountDisclosesIndividual(n)).toBe(false);
  });

  it("an UNKNOWN headcount fails CLOSED in the predicate (it is not a large one)", () => {
    expect(entityHeadcountDisclosesIndividual(null)).toBe(true);
    expect(entityHeadcountDisclosesIndividual(undefined)).toBe(true);
    expect(entityHeadcountDisclosesIndividual(Number.NaN)).toBe(true);
    // A non-finite headcount is not a LARGE headcount either — it is an unknown one, so it fails
    // closed with the rest. (The breakdown cells reach the same answer a different way: a null
    // denominator is caught by the data-absence check one line above them, see §3.)
    expect(entityHeadcountDisclosesIndividual(Number.POSITIVE_INFINITY)).toBe(true);
  });

  it("is a PURE function of the headcount — same input, same answer, no I/O (AC-17)", () => {
    for (const n of [null, 0, 4, 5, 500]) {
      const first = entityHeadcountDisclosesIndividual(n);
      expect(entityHeadcountDisclosesIndividual(n)).toBe(first);
      expect(entityHeadcountDisclosesIndividual(n)).toBe(first);
    }
    const code = readCode("lib/oversight/suppression.ts");
    for (const forbidden of [
      "db",
      "sql",
      "scope",
      "fetch",
      "Date.now",
      "Math.random",
      "await",
    ])
      expect(code, `suppression.ts must not reference ${forbidden}`).not.toContain(
        forbidden,
      );
  });

  it("the privacy sentence is DISTINCT from every data-absence sentence on this surface (AC-5)", () => {
    const absences = [
      "No PLC data",
      "No PLC data for this term",
      ABSENT_NTC_TITLE,
      "CPD data could not be read just now",
      "No PLC attendance data for this term",
    ];
    for (const a of absences) {
      expect(SMALL_ENTITY_DISCLOSURE_TITLE).not.toBe(a);
      expect(SMALL_ENTITY_DISCLOSURE_TITLE).not.toContain(a);
      expect(a).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    }
    // It says the figure EXISTS and is not a zero — the one thing an absence must never claim.
    expect(SMALL_ENTITY_DISCLOSURE_TITLE).toMatch(/[Ww]ithheld/);
    expect(SMALL_ENTITY_DISCLOSURE_TITLE).toMatch(/not zero/);
    expect(SMALL_ENTITY_DISCLOSURE_TITLE).toContain(`fewer than ${SMALL_CELL_THRESHOLD}`);
    for (const a of absences) expect(a).not.toMatch(/withheld/i);
  });

  it("no surface writes a fresh numeric threshold of its own (AC-3)", () => {
    for (const file of [
      "components/oversight/breakdown-table.tsx",
      "components/oversight/cpd-visuals.tsx",
      "lib/oversight/cpd.ts",
    ]) {
      const code = readCode(file);
      // Every comparison that gates the rule must be against the shared constant, never a literal.
      for (const literal of [/<\s*[1-9]\b/, /<=\s*[0-9]\b/, />=\s*[1-9]\b/]) {
        const offenders = (code.match(new RegExp(literal, "g")) ?? []).filter(
          (m) => !/<\s*[1-9][0-9]/.test(m),
        );
        expect(
          offenders,
          `${file} introduced a bare threshold literal ${offenders}`,
        ).toEqual([]);
      }
      expect(code).not.toMatch(/headcount\s*<\s*[0-9]/);
      expect(code).not.toMatch(/SMALL_CELL_THRESHOLD\s*[-+]/);
    }
    // And every use routes through the SHARED predicate rather than a comparison of its own. Five
    // call sites: the two cells' own-withhold check (plc-coverage, cpd-compliance) PLUS the three the
    // R-A differencing defence added — `plcCovWithheld`, `cpdWithheld`, and `cutDiscloses` applied to
    // the combined withheld-headcount SUM (so even the "is the differenced residual a small cell" test
    // reuses the one predicate, never a fresh `< 5`).
    const table = readCode("components/oversight/breakdown-table.tsx");
    expect((table.match(/entityHeadcountDisclosesIndividual\(/g) ?? []).length).toBe(5);
    expect(table).not.toMatch(/< SMALL_CELL_THRESHOLD/);
  });
});

/* ═══════════════ 2 · THE BOUNDARY, IN ONE READ (AC-1, AC-2) ══════════════════════════════════════ */

describe("4 is withheld and 5 is published, on the same read, in the same district", () => {
  it("the fixture really does put a 4-teacher and a 5-teacher school side by side", async () => {
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    expect(b.childLevel).toBe("SCHOOL");
    expect(named(b, FOUR.name).plcAnnualHeadcount).toBe(4);
    expect(named(b, FOUR.name).plcTermHeadcount).toBe(4);
    expect(named(b, FIVE.name).plcAnnualHeadcount).toBe(5);
    expect(named(b, FIVE.name).plcTermHeadcount).toBe(5);
    // ⚠ Both rows carry a REAL figure: the reader is untouched, only the cell is (AC-16).
    expect(named(b, FOUR.name).cpdCompliance).toBeCloseTo(0.25, 12);
    expect(named(b, FOUR.name).plcCoverage).toBeCloseTo(0.5, 12);
  });

  it("the 4-teacher CPD-compliance cell is the em-dash with the privacy title (AC-1)", () => {
    const markup = renderTable([schoolRow("Four SHS", 4, 4)]);
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).toContain("—");
    // No percentage, no DEMO chip, and no "N of M" hover (AC-4).
    expect(markup).not.toMatch(/\d+\.\d%/);
    expect(markup).not.toContain(">DEMO<");
    expect(markup).not.toContain("met the national CPD requirement");
    expect(markup).not.toContain("take part in a PLC");
  });

  it("the 5-teacher cells render EXACTLY as before — figure, chip and both hovers (AC-1)", () => {
    const markup = renderTable([schoolRow("Five SHS", 5, 5)]);
    expect(markup).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).toContain("20.0%"); // 1 of 5, on both cells
    expect(markup).toContain(">DEMO<");
    expect(markup).toContain("1 of 5 teachers met the national CPD requirement");
    expect(markup).toContain("1 of 5 teachers take part in a PLC");
  });

  it("every headcount 1..4 is withheld and every headcount 5..8 is published, both cells", () => {
    for (const hc of [1, 2, 3, 4]) {
      const markup = renderTable([schoolRow(`HC${hc}`, hc, hc)]);
      expect(markup, `headcount ${hc}`).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
      expect(markup, `headcount ${hc}`).not.toMatch(/\d+\.\d%/);
    }
    for (const hc of [5, 6, 7, 8]) {
      const markup = renderTable([schoolRow(`HC${hc}`, hc, hc)]);
      expect(markup, `headcount ${hc}`).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
      expect(markup, `headcount ${hc}`).toMatch(/\d+\.\d%/);
    }
  });

  it("the two cells are gated on their OWN denominator, independently (AC-2)", () => {
    // A 2-teacher TERM roll beside a 40-teacher ANNUAL roll: coverage withheld, compliance shown.
    const termSmall = renderTable([schoolRow("Term-small JHS", 2, 40)]);
    expect(termSmall).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(termSmall).toContain("1 of 40 teachers met the national CPD requirement");
    expect(termSmall).toContain("2.5%"); // the published compliance figure
    expect(termSmall).not.toContain("take part in a PLC"); // the withheld coverage hover

    // …and the reverse. A rule keyed on one headcount for both cells fails one of these two.
    const annualSmall = renderTable([schoolRow("Annual-small JHS", 40, 3)]);
    expect(annualSmall).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(annualSmall).toContain("1 of 40 teachers take part in a PLC");
    expect(annualSmall).toContain("2.5%"); // the published coverage figure
    expect(annualSmall).not.toContain("met the national CPD requirement");
  });

  it("the live district table shows all four outcomes at once", async () => {
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    const markup = renderLive(b, "DISTRICT");
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    // The 5-teacher school's two hovers survive beside the withheld ones.
    expect(markup).toContain("1 of 5 teachers met the national CPD requirement");
    expect(markup).toContain("2 of 5 teachers take part in a PLC");
    // The 4-teacher school's two hovers are gone from the whole document.
    expect(markup).not.toContain("1 of 4 teachers met the national CPD requirement");
    expect(markup).not.toContain("2 of 4 teachers take part in a PLC");
    // TERM_SMALL: its ANNUAL cell publishes (40 on roll) while its TERM cell does not (2 on roll).
    expect(markup).toContain("10 of 40 teachers met the national CPD requirement");
    expect(markup).not.toContain("1 of 2 teachers take part in a PLC");
    // ANNUAL_SMALL: the mirror image.
    expect(markup).toContain("20 of 40 teachers take part in a PLC");
    expect(markup).not.toContain("1 of 3 teachers met the national CPD requirement");
  });
});

/* ═══════════════ 3 · WITHHELD IS NOT ABSENT (AC-6, AC-7) ═════════════════════════════════════════ */

describe("a data absence keeps its own sentence — 'we cannot see it' is never 'we withheld it'", () => {
  it("a NULL denominator stays 'No PLC data' on BOTH cells, never the privacy title (AC-7)", async () => {
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    const r = named(b, NULL_DEN.name);
    // The reader's own view: a real numerator, an unknown denominator, so no rate.
    expect(r.plcTermHeadcount).toBeNull();
    expect(r.plcAnnualHeadcount).toBeNull();
    expect(r.plcCoverage).toBeNull();
    expect(r.cpdCompliance).toBeNull();
    expect(r.plcThresholdRows).toBe(1); // the threshold WAS sourced — only the denominator is gone
    expect(r.plcAnnualRows).toBe(1);

    const markup = renderTable([r]);
    expect(markup).toContain('title="No PLC data"');
    expect(markup).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).not.toMatch(/\d+\.\d%/);
  });

  it("the ⚠ SOURCING GATE wins over the privacy rule at a 3-teacher school (AC-6)", async () => {
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    const r = named(b, UNSOURCED.name);
    expect(r.plcAnnualRows).toBe(1);
    expect(r.plcThresholdRows).toBe(0); // nothing sourced from NTC
    expect(r.plcAnnualHeadcount).toBe(3); // …and the denominator IS below the threshold
    expect(r.cpdCompliance).toBeNull();

    // The compliance cell must say "not yet sourced", NOT "withheld to protect individuals": the
    // figure does not exist, and claiming we are holding one back is a different (false) sentence.
    const compliance = renderTable([
      row({ ...r, plcTermHeadcount: null, plcCoverage: null }),
    ]);
    expect(compliance).toContain(ABSENT_NTC_TITLE);
    expect(compliance).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);

    // Its TERM cell, on the same row, IS withheld — the two are independent and both honest.
    const coverage = renderTable([r]);
    expect(coverage).toContain(ABSENT_NTC_TITLE);
    expect(coverage).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
  });

  it("no ANNUAL row at all stays 'No PLC data' even at a 1-teacher school (AC-6)", async () => {
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    const r = named(b, NO_ANNUAL.name);
    expect(r.plcAnnualRows).toBe(0);
    expect(r.cpdCompliance).toBeNull();
    const markup = renderTable([
      row({ ...r, plcTermHeadcount: null, plcCoverage: null }),
    ]);
    expect(markup).toContain('title="No PLC data"');
    expect(markup).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
  });

  it("the privacy title appears ONLY for a finite 1..4 denominator with a real figure (AC-7)", () => {
    // Absent figure + tiny denominator → the absence wins.
    expect(
      renderTable([
        row({ name: "A", plcTermHeadcount: 2, plcAnnualHeadcount: 2, plcAnnualRows: 0 }),
      ]),
    ).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    // Real figure + unknown denominator → the absence wins.
    expect(renderTable([schoolRow("B", null, null)])).not.toContain(
      SMALL_ENTITY_DISCLOSURE_TITLE,
    );
    // Real figure + tiny denominator → and ONLY here does the privacy title appear.
    expect(renderTable([schoolRow("C", 4, 4)])).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
  });

  it("the privacy branch sits AFTER every data-presence check, in source order (AC-6)", () => {
    const code = readCode("components/oversight/breakdown-table.tsx");
    const cell = code.slice(
      code.indexOf("const cpdComplianceCell"),
      code.indexOf("return (", code.indexOf("const cpdComplianceCell")),
    );
    const privacyAt = cell.indexOf("SMALL_ENTITY_DISCLOSURE_TITLE");
    expect(privacyAt).toBeGreaterThan(-1);
    for (const guard of [
      "ntcProvenance === null",
      "row.plcAnnualRows === 0",
      "row.plcThresholdRows === 0",
      "row.cpdCompliance === null",
    ]) {
      const at = cell.indexOf(guard);
      expect(at, `${guard} is not in the cell at all`).toBeGreaterThan(-1);
      expect(at, `${guard} must be checked BEFORE the privacy branch`).toBeLessThan(
        privacyAt,
      );
    }

    const coverage = code.slice(
      code.indexOf("const plcCoverageCell"),
      code.indexOf("const cpdComplianceCell"),
    );
    expect(coverage.indexOf("row.plcCoverage === null")).toBeLessThan(
      coverage.indexOf("SMALL_ENTITY_DISCLOSURE_TITLE"),
    );
  });

  it("a measured 0% at a 1-teacher school is withheld, not printed as a definite zero", async () => {
    // "0 of 1 teachers take part in a PLC" is the single most disclosive sentence on this surface.
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    const r = named(b, NO_ANNUAL.name);
    expect(r.plcCoverage).toBe(0); // a MEASUREMENT in the reader — unchanged
    const markup = renderTable([r]);
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).not.toContain("0.0%");
    expect(markup).not.toContain("0 of 1 teachers take part in a PLC");
  });
});

/* ═══════════════ 4 · ⚠ THE MAKE-OR-BREAK — RECONCILIATION AND THE TOTAL (AC-12, AC-13) ═══════════ */

describe("withholding is PRESENTATION: the read, the roll-up and the guard are untouched", () => {
  it("the breakdown READS OK with four withheld child rows present (AC-12)", async () => {
    // getChildBreakdown returns `unavailable` the moment Σchildren ≠ total, so an `ok` reading with
    // these rows in it IS the reconciliation. Asserted as a reading, not as a value, on purpose.
    const reading = await getChildBreakdown(districtScope, {
      childLevel: "SCHOOL",
      termPeriodId: S_TERM,
      examPeriodId: PERIOD_ID_EXAM_COHORT,
      annualPeriodId: S_ANNUAL,
      exam: "WASSCE",
    });
    expect(reading.status).toBe("ok");
  });

  it("Σ of the printed rows equals the total row, component by component (AC-12)", async () => {
    for (const [label, scope] of [
      ["DISTRICT", districtScope],
      ["REGION", regionScope],
      ["NATIONAL", nationalScope],
    ] as const) {
      const b = await readBreakdown(scope, S_TERM, S_ANNUAL);
      const rows = allRows(b);
      expect(
        sumOf(rows, (r) => r.plcInPlc),
        label,
      ).toBe(b.total.plcInPlc);
      expect(
        sumOf(rows, (r) => r.plcTermHeadcount),
        label,
      ).toBe(b.total.plcTermHeadcount);
      expect(
        sumOf(rows, (r) => r.plcThreshold),
        label,
      ).toBe(b.total.plcThreshold);
      expect(
        sumOf(rows, (r) => r.plcAnnualHeadcount),
        label,
      ).toBe(b.total.plcAnnualHeadcount);
    }
  });

  it("the withheld schools STILL contribute to the tier's Σnum ÷ Σden (AC-13)", async () => {
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    expect(b.total.plcInPlc).toBe(D.inPlc);
    expect(b.total.plcTermHeadcount).toBe(D.termHeadcount);
    expect(b.total.plcCoverage).toBeCloseTo(D.coverage, 12);
    expect(b.total.plcThreshold).toBe(D.threshold);
    expect(b.total.plcAnnualHeadcount).toBe(D.annualHeadcount);
    expect(b.total.cpdCompliance).toBeCloseTo(D.compliance, 12);

    // The 4-teacher school's 1-of-4 and the 5-teacher school's 1-of-5 are BOTH inside those sums:
    // the denominator carries the 4 and the 5, the numerator carries both 1s.
    expect(D.annualHeadcount).toBe(500 + 4 + 5 + 40 + 3 + 3);
    // …and had withholding nulled the components, the tier would print a DIFFERENT, plausible rate.
    expect(b.total.plcCoverage).not.toBeCloseTo(D.coverageDroppingWithheld, 3);
    expect(b.total.cpdCompliance).not.toBeCloseTo(D.complianceDroppingWithheld, 3);
  });

  it("the TOTAL row prints its figure while four of its children print the em-dash", async () => {
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    const markup = renderLive(b, "DISTRICT");
    expect(markup).toContain("85.1%"); // 387 ÷ 455
    expect(markup).toContain("56.6%"); // 314 ÷ 555
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    // the figures a dropped-component roll-up would have printed
    expect(markup).not.toContain("85.8%");
    expect(markup).not.toContain("57.1%");
  });

  it("⚠ the sharpest case: a total built ENTIRELY from withheld rows still publishes", async () => {
    // Two 3-teacher schools. Every CHILD cell is withheld; the TOTAL (6 teachers) is not.
    const b = await readBreakdown(districtScope, P_TERM, P_ANNUAL);
    expect(b.children).toHaveLength(2);
    for (const r of b.children) {
      expect(r.plcTermHeadcount).toBe(3);
      expect(r.plcAnnualHeadcount).toBe(3);
      expect(r.cpdCompliance).toBeCloseTo(1 / 3, 12); // the reader still holds the real figure
    }
    expect(b.total.plcTermHeadcount).toBe(6);
    expect(b.total.plcInPlc).toBe(3);
    expect(b.total.plcAnnualHeadcount).toBe(6);
    expect(b.total.plcThreshold).toBe(2);
    expect(b.total.cpdCompliance).toBeCloseTo(2 / 6, 12);

    const markup = renderLive(b, "DISTRICT");
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).toContain("50.0%"); // the total's coverage, 3 ÷ 6
    expect(markup).toContain("33.3%"); // the total's compliance, 2 ÷ 6
    expect(markup).toContain("2 of 6 teachers met the national CPD requirement");
    // …and no child's own figure leaked out beside it.
    expect(markup).not.toContain("1 of 3 teachers met the national CPD requirement");
    expect(markup).not.toContain("33.3%</span>".repeat(2));
  });

  it("a TOTAL row whose OWN aggregate is below the threshold IS withheld (AC-15)", () => {
    const total = schoolRow("", 4, 4);
    const markup = renderTable([schoolRow("Child", 4, 4)], "DISTRICT", total);
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).not.toMatch(/\d+\.\d%/);
    // …and a total of 5 publishes, on the same shape of table.
    const published = renderTable(
      [schoolRow("Child", 4, 4)],
      "DISTRICT",
      schoolRow("", 5, 5),
    );
    expect(published).toContain("20.0%");
  });
});

/* ═══════════════ 5 · TIER BEHAVIOUR (AC-14, AC-15) ═══════════════════════════════════════════════ */

describe("the rule is keyed on the ROW's own denominator at every tier", () => {
  it("a DISTRICT child of the region tier is published — its aggregate is 455/555 (AC-14)", async () => {
    const b = await readBreakdown(regionScope, S_TERM, S_ANNUAL);
    expect(b.childLevel).toBe("DISTRICT");
    const wassa = named(b, "Wassa Amenfi West");
    expect(wassa.plcTermHeadcount).toBe(D.termHeadcount);
    expect(wassa.plcAnnualHeadcount).toBe(D.annualHeadcount);
    const markup = renderLive(b, "REGION");
    // The district row PUBLISHES its figure — it is keyed on its OWN 555-teacher denominator, not on
    // its small children one tier down (the point of this tier test): its % renders, not an em-dash.
    expect(markup).toContain("85.1%");
    expect(markup).toContain("56.6%");
    // R-A DIFFERENCING DEFENCE: this seeded region also holds a genuinely TINY district sibling
    // (Sekondi-Takoradi Metro, <5 teachers) which IS withheld, and it is the lone sub-threshold
    // withheld row — so the count-pair tooltips are now dropped from the whole column to stop that
    // 3-teacher district being differenced out of the published sibling + total. The ruling's "inert
    // at region" prose assumed districts are always ≫5; the predicate is headcount-based, so it
    // correctly fires for a real tiny district. The published row's PERCENTAGE is untouched.
    expect(markup).not.toContain(`${D.threshold} of ${D.annualHeadcount}`);
  });

  it("a REGION child of the national tier is published for the same reason (AC-14)", async () => {
    const b = await readBreakdown(nationalScope, S_TERM, S_ANNUAL);
    expect(b.childLevel).toBe("REGION");
    const west = named(b, "Western Region");
    expect(west.plcAnnualHeadcount).toBe(D.annualHeadcount + 3); // + Takoradi SHS
    expect(west.plcTermHeadcount).toBe(D.termHeadcount + 3);
    expect(renderLive(b, "REGION")).toMatch(/\d+\.\d%/);
  });

  it("a child whose OWN aggregate is below the threshold is withheld at ANY tier (AC-15)", async () => {
    // Sekondi-Takoradi Metro holds exactly one 3-teacher school on these periods, so the DISTRICT
    // row itself is a 3-teacher entity. The rule is the denominator's, not the level's.
    const b = await readBreakdown(regionScope, S_TERM, S_ANNUAL);
    const sekondi = named(b, "Sekondi-Takoradi Metro");
    expect(sekondi.plcAnnualHeadcount).toBe(3);
    expect(sekondi.cpdCompliance).toBe(1);
    const markup = renderTable([sekondi], "REGION");
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).not.toContain("100.0%");
    expect(markup).not.toContain("3 of 3 teachers met the national CPD requirement");
  });
});

/* ═══════════════ 6 · THE PANEL (AC-8, AC-9, AC-10, AC-15) ════════════════════════════════════════ */

const RATE_KEYS = [
  "plcCoverage",
  "participation",
  "pointsMean",
  "mandatoryCov",
  "specialisedCov",
  "recommendedCov",
  "thresholdRate",
] as const;

describe("the panel withholds exactly the per-teacher ALL figures of a <5-teacher subtree", () => {
  it("a 4-teacher subtree: every per-teacher figure is WITHHELD and the flag is true (AC-8)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, T_TERM, T_ANNUAL));
    expect(panel.headcount).toBe(4);
    expect(panel.smallEntityWithheld).toBe(true);

    for (const key of RATE_KEYS) {
      const figure = panel[key] as StatusRate;
      expect(figure.status, key).toBe("WITHHELD");
      // ⚠ the INPUTS go with the figure — a published numerator beside a published denominator is
      // the figure, and a parity split beside a withheld total is the complement.
      expect(figure.rate, key).toBeUndefined();
      expect(figure.num, key).toBeUndefined();
      expect(figure.den, key).toBeUndefined();
      expect(figure.bySex, key).toBeUndefined();
    }
    expect(panel.threshold.status).toBe("WITHHELD");
    expect(panel.threshold.value).toBeUndefined();
  });

  it("…and the figures it must NEVER withhold are all still there (AC-10)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, T_TERM, T_ANNUAL));
    expect(panel.schoolsRunning).toEqual({ count: 1, schools: 1 });
    expect(panel.plcTargetMet.status).toBe("MEASURED");
    expect(panel.plcTargetMet.count).toBe(1);
    expect(panel.plcTargetMet.schools).toBe(1);
    expect(panel.ntcCpdTarget).toBe(20);
    expect(panel.annualPlcTarget).toBe(8);
    // The cadence figure is about sessions, not teachers, so it is not a per-teacher figure.
    expect(panel.sessionCoverage.status).toBe("MEASURED");
    expect(panel.sessionCoverage.rate).toBeCloseTo(0.75, 12);
    // The points SUMS (not the mean) stay, per the ruling's explicit list.
    for (const key of [
      "pointsTotal",
      "plcEarnedPoints",
      "mandatory",
      "specialised",
      "recommended",
    ] as const)
      expect((panel[key] as StatusValue).status, key).not.toBe("WITHHELD");
    expect(panel.categoriesReconcile).toBe(true);
  });

  it("the panel RENDERS the privacy em-dash and its caveat, and no per-teacher number", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, T_TERM, T_ANNUAL));
    const markup = renderToStaticMarkup(
      createElement(CpdPanel, {
        data: panel,
        termLabel: "Term 1",
        annualLabel: "2012/13",
        tierNoun: "district",
      }),
    );
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).toContain("withheld, not zero");
    expect(markup).toContain(`fewer than ${SMALL_CELL_THRESHOLD}`);
    // None of the withheld figures printed anywhere: not the rate, not the count, not the roll.
    expect(markup).not.toContain("2 of 4 teachers take part in a PLC");
    expect(markup).not.toContain("1 of 4 teachers met");
    expect(markup).not.toContain("25.0%");
    expect(markup).not.toContain("of teachers on roll");
    // …while the school counts and the school's own PLC target are stated as plainly as ever.
    expect(markup).toContain("1 of 1 school run a Professional Learning Community.");
    expect(markup).toContain("1 of 1 school met their own PLC target (8 PLC pts).");
    // The points SUMS still show — the ruling's explicit carve-out — and keep their DEMO chips.
    expect(markup).toContain("60 pts");
    expect(markup).toContain("of which PLC-earned: ");
    expect(markup).toContain(">DEMO<");
    // The statutory target survives in the READER (asserted above); on the SURFACE it is only ever
    // spoken inside the two withheld sentences, so the rendered panel does not restate "20 pts".
    expect(panel.ntcCpdTarget).toBe(20);
  });

  it("a ≥5-teacher subtree is untouched: nothing withheld, no caveat, no flag (AC-9)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, S_TERM, S_ANNUAL));
    expect(panel.headcount).toBe(D.annualHeadcount);
    expect(panel.smallEntityWithheld).toBe(false);
    for (const key of RATE_KEYS) {
      const figure = panel[key] as StatusRate;
      expect(figure.status, key).not.toBe("WITHHELD");
      expect(figure.rate, key).toBeTypeOf("number");
    }
    expect(panel.threshold.status).toBe("DEMO");
    expect(panel.threshold.value).toBe(D.threshold);
    expect(panel.thresholdRate.rate).toBeCloseTo(D.compliance, 12);
    expect(panel.plcCoverage.rate).toBeCloseTo(D.coverage, 12);

    const markup = renderToStaticMarkup(
      createElement(CpdPanel, {
        data: panel,
        termLabel: "Term 1",
        annualLabel: "2013/14",
        tierNoun: "district",
      }),
    );
    expect(markup).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).not.toContain("withheld, not zero");
    expect(markup).toContain("85.1%");
  });

  it("the panel keys on its OWN aggregate, not its children's: 3+3 publishes (AC-15)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, P_TERM, P_ANNUAL));
    expect(panel.headcount).toBe(6);
    expect(panel.smallEntityWithheld).toBe(false);
    expect(panel.threshold.status).toBe("DEMO");
    expect(panel.threshold.value).toBe(2);
    expect(panel.thresholdRate.rate).toBeCloseTo(2 / 6, 12);
    expect(panel.plcCoverage.rate).toBeCloseTo(3 / 6, 12);
    // …even though BOTH its children's cells are withheld one tier down (asserted in §4).
  });

  it("the caveat line is shown only when something was actually withheld", async () => {
    const withheld = okValue(await getTeacherCpd(districtScope, T_TERM, T_ANNUAL));
    const published = okValue(await getTeacherCpd(districtScope, P_TERM, P_ANNUAL));
    expect(withheld.smallEntityWithheld).toBe(true);
    expect(published.smallEntityWithheld).toBe(false);
    // The two caveats are DIFFERENT sentences about DIFFERENT rules, and may both appear.
    expect(withheld.suppressionCaveat).not.toBeNull();
    expect(withheld.suppressionCaveat).not.toBe(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(withheld.suppressionCaveat).toMatch(/Sex breakdown suppressed/);
  });

  it("⚠ an ABSENT figure in a <5 subtree STAYS ABSENT — never relabelled 'withheld' (AC-6)", async () => {
    // 4 teachers AND the ⚠ SOURCING GATE closed. Both rules apply to the same panel, to DIFFERENT
    // figures, and neither may speak for the other: "we have no NTC feed" is not "we are protecting
    // someone", and a surface that said the latter would be claiming a figure exists.
    const panel = okValue(await getTeacherCpd(districtScope, G_TERM, G_ANNUAL));
    expect(panel.headcount).toBe(4);
    expect(panel.ntcProvenance).toBe("ABSENT");
    expect(panel.smallEntityWithheld).toBe(true);

    // Unsourced → ABSENT, and it must survive the withholding pass untouched.
    for (const key of ["threshold", "specialised", "recommended"] as const)
      expect((panel[key] as StatusValue).status, key).toBe("ABSENT");
    for (const key of ["thresholdRate", "specialisedCov", "recommendedCov"] as const)
      expect((panel[key] as StatusRate).status, key).toBe("ABSENT");

    // Sourced-but-small → WITHHELD, in the same panel, on the same read.
    for (const key of [
      "plcCoverage",
      "participation",
      "pointsMean",
      "mandatoryCov",
    ] as const)
      expect((panel[key] as StatusRate).status, key).toBe("WITHHELD");

    // And the surface says both sentences, each on its own figure.
    const markup = renderToStaticMarkup(
      createElement(CpdPanel, {
        data: panel,
        termLabel: "Term 1",
        annualLabel: "2010/11",
        tierNoun: "district",
      }),
    );
    expect(markup).toContain(ABSENT_NTC_TITLE);
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).toContain("not yet sourced");
  });

  it("WITHHELD is a status of its own — it is neither ABSENT nor a zero", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, T_TERM, T_ANNUAL));
    for (const key of RATE_KEYS) {
      const figure = panel[key] as StatusRate;
      expect(figure.status, key).not.toBe("ABSENT");
      expect(figure.status, key).not.toBe("REAL_ZERO");
      expect(figure.rate ?? null, key).not.toBe(0);
    }
  });
});

/* ═══════════════ 6b · THE TWO CUTS ARE GATED INDEPENDENTLY AT THE PANEL (QA F1) ═════════════════════
 *
 * The panel aggregates a whole subtree, and the TERM and ANNUAL rolls can straddle the threshold in
 * opposite directions. A rule keyed on ONE headcount for both cuts would either disclose a per-teacher
 * TERM figure the breakdown table withholds, or over-withhold a publishable one. Each cut must gate on
 * its OWN roll.
 */
const TERM_CUT_KEYS = ["plcCoverage", "participation"] as const;
const ANNUAL_CUT_KEYS = [
  "pointsMean",
  "mandatoryCov",
  "specialisedCov",
  "recommendedCov",
  "thresholdRate",
] as const;

describe("TERM and ANNUAL per-teacher figures are withheld on their OWN roll (QA F1)", () => {
  it("TERM roll 2, ANNUAL roll 40: the TERM figures withheld, the ANNUAL ones published", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, F_TERM, F_ANNUAL));
    expect(panel.smallEntityWithheld).toBe(true);
    for (const key of TERM_CUT_KEYS)
      expect((panel[key] as StatusRate).status, key).toBe("WITHHELD");
    // The ANNUAL roll is 40, so compliance and every ANNUAL-cut figure is published, not withheld.
    expect(panel.threshold.status, "threshold").not.toBe("WITHHELD");
    expect(panel.threshold.value).toBe(28);
    for (const key of ANNUAL_CUT_KEYS)
      expect((panel[key] as StatusRate).status, key).not.toBe("WITHHELD");
    expect(panel.thresholdRate.rate).toBeCloseTo(28 / 40, 12);
  });

  it("TERM roll 40, ANNUAL roll 3: the TERM figures published, the ANNUAL ones withheld", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, H_TERM, H_ANNUAL));
    expect(panel.smallEntityWithheld).toBe(true);
    for (const key of TERM_CUT_KEYS)
      expect((panel[key] as StatusRate).status, key).not.toBe("WITHHELD");
    expect(panel.plcCoverage.rate).toBeCloseTo(22 / 40, 12);
    // The ANNUAL roll is 3 → "1 of 3 met" is attributable, so compliance and the covs are withheld.
    expect(panel.threshold.status, "threshold").toBe("WITHHELD");
    for (const key of ANNUAL_CUT_KEYS)
      expect((panel[key] as StatusRate).status, key).toBe("WITHHELD");
  });

  it("the panel and the breakdown table now AGREE about the same TERM figure", async () => {
    // The breakdown coverage cell gates on plcTermHeadcount; the F subtree's single school has a
    // TERM roll of 2, so the table withholds "1 of 2 take part in a PLC" — and so must the panel.
    const panel = okValue(await getTeacherCpd(districtScope, F_TERM, F_ANNUAL));
    expect(panel.plcCoverage.status).toBe("WITHHELD");
    const markup = renderToStaticMarkup(
      createElement(CpdPanel, {
        data: panel,
        termLabel: "Term 1",
        annualLabel: "2009/10",
        tierNoun: "district",
      }),
    );
    expect(markup).not.toContain("1 of 2 teachers take part in a PLC");
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    // The caveat must NOT misstate the entity's size next to the PUBLISHED annual figures (Dex F1).
    // The term line names the term; the year's "28 of 40 teachers met …" is shown; and nothing on
    // the panel claims "fewer than 5 … in total" beside that 40-teacher sentence.
    expect(markup).toContain("per-teacher PLC figures are withheld");
    expect(markup).toContain("fewer than 5 teachers are on roll this term");
    expect(markup).toContain("28 of 40 teachers met the national CPD requirement");
    expect(markup).not.toContain("in total");
    expect(markup).not.toContain("per-teacher CPD figures are withheld");
  });

  it("the converse H panel names the YEAR, not the term, and publishes the term figure", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, H_TERM, H_ANNUAL));
    const markup = renderToStaticMarkup(
      createElement(CpdPanel, {
        data: panel,
        termLabel: "Term 1",
        annualLabel: "2008/09",
        tierNoun: "district",
      }),
    );
    expect(markup).toContain("per-teacher CPD figures are withheld");
    expect(markup).toContain("fewer than 5 teachers are on roll this year");
    expect(markup).not.toContain("per-teacher PLC figures are withheld");
    // The 40-teacher term roll publishes coverage; only the 3-teacher year is withheld.
    expect(markup).toContain("22 of 40 teachers take part in a PLC");
    expect(markup).not.toContain("in total");
  });
});

/* ═══════════════ 7 · NOTHING ELSE MOVED (AC-11, AC-16) ═══════════════════════════════════════════ */

describe("no other column, no new read, no new scope dependency", () => {
  it("the non-CPD cells of a withheld row render exactly as they would otherwise (AC-11)", () => {
    const nonCpd: Partial<BreakdownRow> = {
      enrolment: 123,
      schoolsFiling: 1,
      candidates: 20,
      qualified: 15,
      wassceRate: 0.75,
      ptr: 28.5,
      staffEnrolment: 123,
      teachers: 4,
      presentDays: 90,
      enrolledDays: 100,
      attendanceRate: 0.9,
      femaleEnrolment: 60,
      girlsShare: 0.4878,
      postsEstablished: 6,
      vacancyShortage: 2,
      vacancySurplus: 0,
      vacancyNet: 2,
      vacancyRate: 1 / 3,
      schoolsWithEstablishment: 1,
    };
    const withheld = renderTable([schoolRow("Tiny JHS", 4, 4, nonCpd)]);
    const published = renderTable([schoolRow("Tiny JHS", 40, 40, nonCpd)]);
    for (const expected of ["123", "75%", "28.5:1", "+2 unfilled", ">20<"]) {
      expect(withheld, expected).toContain(expected);
      expect(published, expected).toContain(expected);
    }

    // …and said exactly, not by inspection: EXACTLY TWO of the row's cells differ between the two
    // documents, and both of them are the CPD cells. Any other column moving fails here.
    const bodyCells = (markup: string): string[] => {
      const body = markup.slice(markup.indexOf("<tbody>"));
      const firstRow = body.slice(0, body.indexOf("</tr>"));
      return firstRow.match(/<td[\s\S]*?<\/td>/g) ?? [];
    };
    const a = bodyCells(withheld);
    const b = bodyCells(published);
    expect(a).toHaveLength(b.length);
    expect(a.length).toBeGreaterThan(5);
    const differing = a
      .map((cell, i) => (cell === b[i] ? null : i))
      .filter((i) => i !== null);
    expect(differing).toHaveLength(2);
    for (const i of differing as number[]) {
      expect(a[i]).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
      expect(b[i]).toMatch(/2\.5%/);
    }
    expect(published).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
  });

  it("the suppression path reads no data and knows no jurisdiction (AC-16)", () => {
    const suppression = readCode("lib/oversight/suppression.ts");
    expect(suppression).not.toContain("jurisdiction");
    expect(suppression).not.toMatch(/\bimport\b/);

    const table = readCode("components/oversight/breakdown-table.tsx");
    expect(table).not.toContain("scope.jurisdictionId");
    expect(table).not.toContain("jurisdictionId");
    // The cells consult ONLY fields the row already carried — no new column was selected.
    const code = readCode("lib/oversight/breakdown.ts");
    const facts = code.slice(code.indexOf("facts as ("), code.indexOf("attributed as ("));
    const plcArms = facts.split("from fact_plc_participation fpp").slice(1);
    expect(plcArms).toHaveLength(2);
    const allowed = [
      "fpp.jurisdiction_id",
      "fpp.teachers_in_plc",
      "fpp.teacher_headcount",
      "fpp.teachers_meeting_cpd_threshold",
      "fpp.period_id",
      "fpp.sex",
    ];
    for (const arm of plcArms)
      for (const ref of arm.match(/fpp\.[a-z_]+/g) ?? [])
        expect(allowed, `unexpected column ${ref} in a PLC arm`).toContain(ref);
  });

  it("the rule is deterministic: two reads and two renders are byte-identical (AC-17)", async () => {
    const first = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    const second = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(renderLive(second, "DISTRICT")).toBe(renderLive(first, "DISTRICT"));

    const panelA = okValue(await getTeacherCpd(districtScope, T_TERM, T_ANNUAL));
    const panelB = okValue(await getTeacherCpd(districtScope, T_TERM, T_ANNUAL));
    expect(JSON.stringify(panelB)).toBe(JSON.stringify(panelA));
  });
});

/* ═══════════════ 8 · TENANT ISOLATION — withholding is not a hiding place (AC-16) ════════════════ */

describe("the privacy rule does not change who can see what", () => {
  it("a district officer never sees the other district's tiny school, withheld or not", async () => {
    const b = await readBreakdown(districtScope, S_TERM, S_ANNUAL);
    expect(b.children.map((r) => r.name)).not.toContain(OTHER.name);
    expect(b.children.map((r) => r.name)).not.toContain("Sekondi-Takoradi Metro");
    // A leak would show as 458 / 390 on the TERM cut and 558 / 317 on the ANNUAL one.
    expect(b.total.plcTermHeadcount).toBe(D.termHeadcount);
    expect(b.total.plcAnnualHeadcount).toBe(D.annualHeadcount);
    expect(b.total.plcThreshold).toBe(D.threshold);
    expect(b.unattributed).toBeNull();

    // …and the other district's school name appears nowhere in the rendered document either.
    expect(renderLive(b, "DISTRICT")).not.toContain(OTHER.name);

    // The panel, read through the same app role, agrees.
    const panel = okValue(await getTeacherCpd(districtScope, S_TERM, S_ANNUAL));
    expect(panel.headcount).toBe(D.annualHeadcount);
    expect(panel.threshold.value).toBe(D.threshold);
  });

  it("the region and national officers pool BOTH districts, tiny school included", async () => {
    const region = await readBreakdown(regionScope, S_TERM, S_ANNUAL);
    const national = await readBreakdown(nationalScope, S_TERM, S_ANNUAL);
    expect(region.total.plcAnnualHeadcount).toBe(D.annualHeadcount + 3);
    expect(national.total.plcAnnualHeadcount).toBe(D.annualHeadcount + 3);
    expect(region.total.plcThreshold).toBe(D.threshold + 3);
  });
});
