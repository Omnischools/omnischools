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
import {
  getTeacherCpd,
  type StatusRate,
  type StatusValue,
  type TeacherCpdPanel,
} from "@/lib/oversight/cpd";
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
 * QA GATE — SMALL-SCHOOL **DIFFERENCING** AND THE SINGLETON SUMS
 * (/mnt/project-files/increment-l/CPD-SMALL-SCHOOL-DIFFERENCING-RULING.md, AC-1…27).
 *
 * #403 closed the PRIMARY disclosure (a <5-teacher entity's own per-teacher cell). This file is the
 * gate for the four residuals the ruling closes, and it is adversarial about the ways each one could
 * look right in a screenshot and still be wrong:
 *
 *  R-A  The COMPLEMENT. A withheld child's figure is recoverable by SUBTRACTION from the published
 *       siblings' and the TOTAL row's integer count pairs, because Σchildren ≡ total. The defence
 *       drops the integer pairs from the WHOLE column — and the two failure modes are symmetric:
 *       UNDER-suppressing (the lone-withheld and the 2+2 cases) and OVER-suppressing (3+4 = 7 is a
 *       legitimate ≥5 aggregate and its siblings' pairs MUST stay). Both are tested on the same
 *       predicate, per cut, at every tier.
 *  R-B  The SINGLETON SUMS. A sum over exactly one teacher IS that teacher's record. The boundary is
 *       `== 1`, so M=2/3/4 must still PUBLISH — an implementation that reused `< SMALL_CELL_THRESHOLD`
 *       would pass a "small school withholds its sums" test and fail this one.
 *  R-B' The SUBPOPULATION DIVISOR. `pointsMean` divides by the EARNERS, not the roll, so a 2-earner
 *       mean at a 40-teacher district is a 2-person cell with a large headcount beside it.
 *  R-F4 The statutory constant, restated standalone on a fully-withheld panel.
 *
 * And the cross-cutting claim both arms share: NOTHING IS MUTATED. Every numerator, denominator,
 * percentage and reconciliation is byte-identical — the only thing that moves is a `title` attribute
 * and a figure's `status`.
 *
 * FIXTURE DISCIPLINE: own `dim_period` rows only, no own jurisdictions, PLC rows only on this file's
 * periods, everything removed in `afterAll` — so every other file's reads stay true under
 * `fileParallelism: false`.
 */

/* ══════════════════════════════════════ the fixture ══════════════════════════════════════════════ */

/** R-A · ONE 3-teacher school among several ≥5 — the lone-withheld differencing case. */
const DIFF_TERM = "20000000-0000-4000-8000-00000000e201";
const DIFF_ANNUAL = "20000000-0000-4000-8000-00000000e202";
/** R-A · every school ≥5 everywhere (including the other district) — the predicate must stay inert. */
const CLEAN_TERM = "20000000-0000-4000-8000-00000000e203";
const CLEAN_ANNUAL = "20000000-0000-4000-8000-00000000e204";
/**
 * R-A · the officer's district is all ≥5; the OTHER district holds one 3-teacher school. At DISTRICT
 * scope the predicate must NOT fire (the tiny row is outside the subtree — AC-26); at REGION scope the
 * tiny DISTRICT child is itself withheld and the pairs must drop.
 */
const TINY_TERM = "20000000-0000-4000-8000-00000000e205";
const TINY_ANNUAL = "20000000-0000-4000-8000-00000000e206";
/** R-B · the boundary, one subtree per M. M1 is the singleton; 2/3/4 must still publish their sums. */
const M1_ANNUAL = "20000000-0000-4000-8000-00000000e207";
const M2_ANNUAL = "20000000-0000-4000-8000-00000000e208";
const M3_ANNUAL = "20000000-0000-4000-8000-00000000e209";
const M4_ANNUAL = "20000000-0000-4000-8000-00000000e20a";
/** R-B · M=1 with the ⚠ SOURCING GATE closed but the statutory constant present (AC-13, AC-23). */
const GATE1_ANNUAL = "20000000-0000-4000-8000-00000000e20b";
/** R-B · a NULL headcount with real points — the gate fails OPEN, the sums stay published (AC-13). */
const NULLHC_ANNUAL = "20000000-0000-4000-8000-00000000e20c";
/** R-B' · 40 on roll, 2 earners — the mean's own divisor is the small cell (AC-17). */
const E2_ANNUAL = "20000000-0000-4000-8000-00000000e20d";
/** R-B' · 40 on roll, 0 earners — ABSENT, never WITHHELD (AC-20). */
const E0_ANNUAL = "20000000-0000-4000-8000-00000000e20e";
/** R-B' · 40 on roll, NULL points columns — ABSENT, never WITHHELD (AC-20). */
const ENULL_ANNUAL = "20000000-0000-4000-8000-00000000e20f";
/** R-B' · 40 on roll, 30 earners — publishes normally (AC-18). */
const E30_ANNUAL = "20000000-0000-4000-8000-00000000e210";
/** R-B' · the parity split: 20 women / 20 men on roll, 3 women earners vs 25 men (AC-28/30). */
const SEX_ANNUAL = "20000000-0000-4000-8000-00000000e211";
/** R-B'.1 · 20/20 on roll, women earners 0 (ABSENT) vs 25 men — no complementary drop (AC-29). */
const SEX_ABSENT_ANNUAL = "20000000-0000-4000-8000-00000000e212";
/** R-B'.1 · 20/20 on roll, both sexes' earners ≥5 (10 vs 12) — the split publishes (AC-29). */
const SEX_OK_ANNUAL = "20000000-0000-4000-8000-00000000e213";
/**
 * R-B'.1 · the MIRROR of SEX_ANNUAL: the MEN's earner count is the small cell (3) and the WOMEN's is
 * large (25). "EITHER sex" is a two-sided predicate (AC-29), and a gate that checked only one sex
 * would pass every other test in this file — so the mirror is its own fixture.
 */
const SEX_M_ANNUAL = "20000000-0000-4000-8000-00000000e214";

const PERIODS = [
  DIFF_TERM,
  DIFF_ANNUAL,
  CLEAN_TERM,
  CLEAN_ANNUAL,
  TINY_TERM,
  TINY_ANNUAL,
  M1_ANNUAL,
  M2_ANNUAL,
  M3_ANNUAL,
  M4_ANNUAL,
  GATE1_ANNUAL,
  NULLHC_ANNUAL,
  E2_ANNUAL,
  E0_ANNUAL,
  ENULL_ANNUAL,
  E30_ANNUAL,
  SEX_ANNUAL,
  SEX_ABSENT_ANNUAL,
  SEX_OK_ANNUAL,
  SEX_M_ANNUAL,
];

const BIG = { id: JUR.schoolPublicNoConsent, name: "Amenfiman SHS" } as const;
/** ⚠ THREE teachers on both cuts — the lone withheld row of the DIFF district. */
const SMALL = { id: JUR.schoolPublicConsented, name: "Asankrangwa SHS" } as const;
const MID = { id: JUR.schoolPrivateConsented, name: "St. Monica Mission SHS" } as const;
const OTHER_IN = { id: JUR.schoolPublicStale, name: "Wassa Akropong JHS" } as const;
/** In the OTHER district (Sekondi-Takoradi Metro) — an RLS leak is identifiable BY VALUE. */
const OUTSIDE = { id: JUR.schoolOutsideSubtree, name: "Takoradi SHS" } as const;

/** The DIFF district's honest arithmetic — the figures the table must still print. */
const DIFF = {
  inPlc: 40 + 2 + 10 + 5, // 57
  termHeadcount: 50 + 3 + 20 + 10, // 83
  threshold: 30 + 1 + 12 + 6, // 49
  annualHeadcount: 60 + 3 + 25 + 12, // 100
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

/** One TERM row, sex='ALL'. The stored rate is planted at 99.00 — a value that matches nothing. */
async function plantTerm(
  periodId: string,
  id: string,
  hc: number | null,
  inPlc: number | null,
): Promise<void> {
  await owner`
    insert into fact_plc_participation
      (jurisdiction_id, period_id, sex, schools_running_plc_count, teacher_headcount,
       sessions_held, sessions_expected, attendance_events, attendance_expected,
       plc_participation_rate, teachers_in_plc, source, as_of_date)
    values
      (${id}::uuid, ${periodId}::uuid, 'ALL'::ov_sex, 1, ${hc},
       3, 4, 6, 8, 99.00, ${inPlc}, 'OPERATIONAL_AGG', now())
  `;
}

interface AnnualPlant {
  hc: number | null;
  /** `teachers_meeting_cpd_threshold`; `null` closes the whole NTC set (the ⚠ sourcing gate). */
  thr: number | null;
  total: number | null;
  /** `cpd_points_teacher_count` — the MEAN's own divisor, a subpopulation of the roll (R-B'). */
  teachers: number | null;
  mandatory?: number | null;
  specialised?: number | null;
  recommended?: number | null;
  plcEarned?: number | null;
  plcEarnedTeachers?: number | null;
  /** The NATIONAL statutory constant — set INDEPENDENTLY of the sourcing gate, for AC-23. */
  ntcTarget?: number | null;
  sex?: "ALL" | "MALE" | "FEMALE";
}

/** One ANNUAL row. Every NTC column is stated explicitly — this file is about their exact states. */
async function plantAnnual(periodId: string, id: string, p: AnnualPlant): Promise<void> {
  const sourced = p.thr !== null;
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
      (${id}::uuid, ${periodId}::uuid, ${p.sex ?? "ALL"}::ov_sex, 1, ${p.hc},
       ${p.total}, ${p.teachers}, 99.00,
       ${p.thr}, 8, ${p.ntcTarget === undefined ? (sourced ? 20 : null) : p.ntcTarget},
       ${p.mandatory ?? null}, ${p.specialised ?? null}, ${p.recommended ?? null},
       ${sourced ? 1 : null}, ${sourced ? 1 : null}, ${sourced ? 1 : null},
       ${p.plcEarned ?? null}, ${p.plcEarnedTeachers ?? null},
       'OPERATIONAL_AGG', now())
  `;
}

/** A populated, reconciling points record for a subtree of `m` teachers (M + S + R = total). */
const pointsFor = (m: number): AnnualPlant => ({
  hc: m,
  thr: 1,
  total: 18 * m,
  teachers: m,
  mandatory: 10 * m,
  specialised: 5 * m,
  recommended: 3 * m,
  plcEarned: 12 * m,
  plcEarnedTeachers: m,
});

beforeAll(async () => {
  owner = adminAnalytics();

  await owner`
    insert into dim_period (period_id, academic_year, term, period_type, is_current) values
      (${DIFF_TERM}::uuid,     '2007/08', 1,    'TERM',   false),
      (${DIFF_ANNUAL}::uuid,   '2007/08', null, 'ANNUAL', false),
      (${CLEAN_TERM}::uuid,    '2006/07', 1,    'TERM',   false),
      (${CLEAN_ANNUAL}::uuid,  '2006/07', null, 'ANNUAL', false),
      (${TINY_TERM}::uuid,     '2005/06', 1,    'TERM',   false),
      (${TINY_ANNUAL}::uuid,   '2005/06', null, 'ANNUAL', false),
      (${M1_ANNUAL}::uuid,     '2004/05', null, 'ANNUAL', false),
      (${M2_ANNUAL}::uuid,     '2003/04', null, 'ANNUAL', false),
      (${M3_ANNUAL}::uuid,     '2002/03', null, 'ANNUAL', false),
      (${M4_ANNUAL}::uuid,     '2001/02', null, 'ANNUAL', false),
      (${GATE1_ANNUAL}::uuid,  '2000/01', null, 'ANNUAL', false),
      (${NULLHC_ANNUAL}::uuid, '1999/00', null, 'ANNUAL', false),
      (${E2_ANNUAL}::uuid,     '1998/99', null, 'ANNUAL', false),
      (${E0_ANNUAL}::uuid,     '1997/98', null, 'ANNUAL', false),
      (${ENULL_ANNUAL}::uuid,  '1996/97', null, 'ANNUAL', false),
      (${E30_ANNUAL}::uuid,    '1995/96', null, 'ANNUAL', false),
      (${SEX_ANNUAL}::uuid,    '1994/95', null, 'ANNUAL', false),
      (${SEX_ABSENT_ANNUAL}::uuid, '1993/94', null, 'ANNUAL', false),
      (${SEX_OK_ANNUAL}::uuid, '1992/93', null, 'ANNUAL', false),
      (${SEX_M_ANNUAL}::uuid,  '1991/92', null, 'ANNUAL', false)
  `;

  /* R-A · the lone-withheld district: 3 teachers at SMALL, everyone else ≥5, on BOTH cuts. */
  await plantTerm(DIFF_TERM, BIG.id, 50, 40);
  await plantTerm(DIFF_TERM, SMALL.id, 3, 2);
  await plantTerm(DIFF_TERM, MID.id, 20, 10);
  await plantTerm(DIFF_TERM, OTHER_IN.id, 10, 5);
  await plantAnnual(DIFF_ANNUAL, BIG.id, { ...pointsFor(60), thr: 30 });
  await plantAnnual(DIFF_ANNUAL, SMALL.id, { ...pointsFor(3), thr: 1 });
  await plantAnnual(DIFF_ANNUAL, MID.id, { ...pointsFor(25), thr: 12 });
  await plantAnnual(DIFF_ANNUAL, OTHER_IN.id, { ...pointsFor(12), thr: 6 });

  /* R-A · every school ≥5, in BOTH districts — the predicate has nothing to fire on at any tier. */
  await plantTerm(CLEAN_TERM, BIG.id, 50, 40);
  await plantTerm(CLEAN_TERM, MID.id, 20, 10);
  await plantTerm(CLEAN_TERM, OUTSIDE.id, 50, 25);
  await plantAnnual(CLEAN_ANNUAL, BIG.id, { ...pointsFor(60), thr: 30 });
  await plantAnnual(CLEAN_ANNUAL, MID.id, { ...pointsFor(25), thr: 12 });
  await plantAnnual(CLEAN_ANNUAL, OUTSIDE.id, { ...pointsFor(50), thr: 25 });

  /* R-A · the tiny row lives in the OTHER district only. */
  await plantTerm(TINY_TERM, BIG.id, 50, 40);
  await plantTerm(TINY_TERM, MID.id, 20, 10);
  await plantTerm(TINY_TERM, OUTSIDE.id, 3, 2);
  await plantAnnual(TINY_ANNUAL, BIG.id, { ...pointsFor(60), thr: 30 });
  await plantAnnual(TINY_ANNUAL, MID.id, { ...pointsFor(25), thr: 12 });
  await plantAnnual(TINY_ANNUAL, OUTSIDE.id, { ...pointsFor(3), thr: 1 });

  /* R-B · the boundary. ONE school per subtree, so the panel's aggregate IS that school's roll. */
  await plantAnnual(M1_ANNUAL, SMALL.id, pointsFor(1));
  await plantAnnual(M2_ANNUAL, SMALL.id, pointsFor(2));
  await plantAnnual(M3_ANNUAL, SMALL.id, pointsFor(3));
  await plantAnnual(M4_ANNUAL, SMALL.id, pointsFor(4));

  /* R-B · M=1 with NO NTC sourcing, but the national constant still stated by the feed. */
  await plantAnnual(GATE1_ANNUAL, SMALL.id, {
    hc: 1,
    thr: null,
    total: null,
    teachers: null,
    plcEarned: 12,
    plcEarnedTeachers: 1,
    ntcTarget: 20,
  });

  /* R-B · an UNKNOWN headcount beside a real points record: the singleton gate must fail OPEN. */
  await plantAnnual(NULLHC_ANNUAL, SMALL.id, { ...pointsFor(1), hc: null });

  /* R-B' · the divisor cases, all at a 40-teacher roll (so #403's headcount gate is inert). */
  await plantAnnual(E2_ANNUAL, SMALL.id, { ...pointsFor(40), hc: 40, teachers: 2 });
  await plantAnnual(E0_ANNUAL, SMALL.id, {
    ...pointsFor(40),
    hc: 40,
    total: 0,
    teachers: 0,
  });
  await plantAnnual(ENULL_ANNUAL, SMALL.id, {
    ...pointsFor(40),
    hc: 40,
    total: null,
    teachers: null,
  });
  await plantAnnual(E30_ANNUAL, SMALL.id, { ...pointsFor(40), hc: 40, teachers: 30 });

  /* R-B' · the parity split. Both sexes are ≥5 ON ROLL (so #403 publishes the split at all), and the
     women's EARNER count is 3 — a small cell behind a large headcount. ALL = MALE + FEMALE. */
  await plantAnnual(SEX_ANNUAL, SMALL.id, {
    hc: 40,
    thr: 20,
    total: 600,
    teachers: 28,
    mandatory: 300,
    specialised: 200,
    recommended: 100,
    plcEarned: 400,
    plcEarnedTeachers: 28,
  });
  await plantAnnual(SEX_ANNUAL, SMALL.id, {
    hc: 20,
    thr: 10,
    total: 500,
    teachers: 25,
    mandatory: 250,
    specialised: 170,
    recommended: 80,
    plcEarned: 340,
    plcEarnedTeachers: 25,
    sex: "MALE",
  });
  await plantAnnual(SEX_ANNUAL, SMALL.id, {
    hc: 20,
    thr: 10,
    total: 100,
    teachers: 3,
    mandatory: 50,
    specialised: 30,
    recommended: 20,
    plcEarned: 60,
    plcEarnedTeachers: 3,
    sex: "FEMALE",
  });

  /* R-B'.1 · women earners 0 (ABSENT, not a 1..4 small cell); men earners 25. No complementary drop. */
  await plantAnnual(SEX_ABSENT_ANNUAL, SMALL.id, {
    hc: 40,
    thr: 20,
    total: 500,
    teachers: 25,
    mandatory: 250,
    specialised: 170,
    recommended: 80,
    plcEarned: 340,
    plcEarnedTeachers: 25,
  });
  await plantAnnual(SEX_ABSENT_ANNUAL, SMALL.id, {
    hc: 20,
    thr: 10,
    total: 500,
    teachers: 25,
    mandatory: 250,
    specialised: 170,
    recommended: 80,
    plcEarned: 340,
    plcEarnedTeachers: 25,
    sex: "MALE",
  });
  await plantAnnual(SEX_ABSENT_ANNUAL, SMALL.id, {
    hc: 20,
    thr: 10,
    total: 0,
    teachers: 0,
    mandatory: 0,
    specialised: 0,
    recommended: 0,
    plcEarned: 0,
    plcEarnedTeachers: 0,
    sex: "FEMALE",
  });

  /* R-B'.1 · both sexes' earners ≥5 (10 women, 12 men) — the split publishes for both. */
  await plantAnnual(SEX_OK_ANNUAL, SMALL.id, {
    hc: 40,
    thr: 20,
    total: 440,
    teachers: 22,
    mandatory: 220,
    specialised: 132,
    recommended: 88,
    plcEarned: 330,
    plcEarnedTeachers: 22,
  });
  await plantAnnual(SEX_OK_ANNUAL, SMALL.id, {
    hc: 20,
    thr: 10,
    total: 240,
    teachers: 12,
    mandatory: 120,
    specialised: 72,
    recommended: 48,
    plcEarned: 180,
    plcEarnedTeachers: 12,
    sex: "MALE",
  });
  await plantAnnual(SEX_OK_ANNUAL, SMALL.id, {
    hc: 20,
    thr: 10,
    total: 200,
    teachers: 10,
    mandatory: 100,
    specialised: 60,
    recommended: 40,
    plcEarned: 150,
    plcEarnedTeachers: 10,
    sex: "FEMALE",
  });

  /* R-B'.1 · the MIRROR: the MEN are the small earner cell (3), the women are large (25). */
  await plantAnnual(SEX_M_ANNUAL, SMALL.id, {
    hc: 40,
    thr: 20,
    total: 600,
    teachers: 28,
    mandatory: 300,
    specialised: 200,
    recommended: 100,
    plcEarned: 400,
    plcEarnedTeachers: 28,
  });
  await plantAnnual(SEX_M_ANNUAL, SMALL.id, {
    hc: 20,
    thr: 10,
    total: 100,
    teachers: 3,
    mandatory: 50,
    specialised: 30,
    recommended: 20,
    plcEarned: 60,
    plcEarnedTeachers: 3,
    sex: "MALE",
  });
  await plantAnnual(SEX_M_ANNUAL, SMALL.id, {
    hc: 20,
    thr: 10,
    total: 500,
    teachers: 25,
    mandatory: 250,
    specialised: 170,
    recommended: 80,
    plcEarned: 340,
    plcEarnedTeachers: 25,
    sex: "FEMALE",
  });
});

afterAll(async () => {
  await owner`delete from fact_plc_participation where period_id in ${owner(PERIODS)}`;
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
  unattributed: BreakdownRow | null = null,
): string {
  return renderToStaticMarkup(
    createElement(BreakdownTable, {
      ntcProvenance: "DEMO" as const,
      chrome: breakdownChrome(level, level === "DISTRICT" ? "Wassa Amenfi West" : null),
      homeId: null,
      breakdown: {
        childLevel: level === "DISTRICT" ? "SCHOOL" : "DISTRICT",
        children: rows,
        unattributed,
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

function renderPanel(data: TeacherCpdPanel): string {
  return renderToStaticMarkup(
    createElement(CpdPanel, {
      data,
      termLabel: "Term 1",
      annualLabel: "2024/25",
      tierNoun: "district",
    }),
  );
}

/** A row carrying BOTH cuts' data, named so a failure reads like a sentence. */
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

/** The TOTAL row for a set of child rows — the Σ the table itself is given by `breakdown.ts`. */
const totalOf = (rows: BreakdownRow[]): BreakdownRow => {
  const inPlc = sumOf(rows, (r) => r.plcInPlc);
  const termHc = sumOf(rows, (r) => r.plcTermHeadcount);
  const thr = sumOf(rows, (r) => r.plcThreshold);
  const annualHc = sumOf(rows, (r) => r.plcAnnualHeadcount);
  return row({
    plcInPlc: inPlc,
    plcTermHeadcount: termHc,
    plcCoverage: termHc === 0 ? null : inPlc / termHc,
    plcThreshold: thr,
    plcAnnualHeadcount: annualHc,
    plcThresholdRows: 1,
    plcAnnualRows: 1,
    cpdCompliance: annualHc === 0 ? null : thr / annualHc,
  });
};

const PLC_PAIR = /\d+ of \d+ teachers take part in a PLC/;
const CPD_PAIR = /\d+ of \d+ teachers met the national CPD requirement/;
/** Every integer count pair rendered anywhere in the markup, so a leak names itself. */
const pairsIn = (markup: string, re: RegExp): string[] =>
  markup.match(new RegExp(re.source, "g")) ?? [];

/* ═══════════ R-A · 1 · THE LONE WITHHELD CHILD, ON A LIVE READ (AC-1, 2, 3, 9, 10) ═══════════════ */

describe("R-A · a lone withheld child cannot be differenced out of the column", () => {
  it("the 3-teacher school keeps its PRIMARY em-dash on BOTH cells, unchanged (AC-1)", async () => {
    const b = await readBreakdown(districtScope, DIFF_TERM, DIFF_ANNUAL);
    const small = named(b, SMALL.name);
    // The READER still holds the real figures — the withholding is presentation, as in #403.
    expect(small.plcTermHeadcount).toBe(3);
    expect(small.plcAnnualHeadcount).toBe(3);
    expect(small.plcCoverage).toBeCloseTo(2 / 3, 12);
    expect(small.cpdCompliance).toBeCloseTo(1 / 3, 12);

    const markup = renderLive(b, "DISTRICT");
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).not.toContain("66.7%"); // its own coverage
    expect(markup).not.toContain("33.3%"); // its own compliance
    // …and the privacy em-dash is still VISIBLY DISTINCT from a data absence (AC-10).
    expect(markup).not.toContain('title="No PLC data"');
    expect(markup).not.toContain(ABSENT_NTC_TITLE);
  });

  it("every percentage STILL renders, total included, byte-equal to Σnum÷Σden (AC-2, AC-9)", async () => {
    const b = await readBreakdown(districtScope, DIFF_TERM, DIFF_ANNUAL);
    // The reconciliation the reader enforces, component by component — untouched by the defence.
    const rows = allRows(b);
    expect(sumOf(rows, (r) => r.plcInPlc)).toBe(b.total.plcInPlc);
    expect(sumOf(rows, (r) => r.plcTermHeadcount)).toBe(b.total.plcTermHeadcount);
    expect(sumOf(rows, (r) => r.plcThreshold)).toBe(b.total.plcThreshold);
    expect(sumOf(rows, (r) => r.plcAnnualHeadcount)).toBe(b.total.plcAnnualHeadcount);
    expect(b.total.plcInPlc).toBe(DIFF.inPlc);
    expect(b.total.plcTermHeadcount).toBe(DIFF.termHeadcount);
    expect(b.total.plcThreshold).toBe(DIFF.threshold);
    expect(b.total.plcAnnualHeadcount).toBe(DIFF.annualHeadcount);
    expect(b.total.plcCoverage).toBeCloseTo(DIFF.inPlc / DIFF.termHeadcount, 12);
    expect(b.total.cpdCompliance).toBeCloseTo(DIFF.threshold / DIFF.annualHeadcount, 12);

    const markup = renderLive(b, "DISTRICT");
    // The TOTAL row's two figures: 57 ÷ 83 and 49 ÷ 100, to the house precision.
    expect(markup).toContain("68.7%");
    expect(markup).toContain("49.0%");
    // Every PUBLISHED sibling percentage, on both cuts.
    for (const pct of ["80.0%", "50.0%", "48.0%"]) expect(markup).toContain(pct);
  });

  it("⚠ NO integer count pair survives anywhere on EITHER affected column (AC-3)", async () => {
    const b = await readBreakdown(districtScope, DIFF_TERM, DIFF_ANNUAL);
    const markup = renderLive(b, "DISTRICT");
    // The attack, stated as arithmetic: with the siblings' and the total's pairs published, the
    // withheld child is `49 − (30 + 12 + 6) = 1` of `100 − (60 + 25 + 12) = 3`.
    expect(pairsIn(markup, CPD_PAIR)).toEqual([]);
    expect(pairsIn(markup, PLC_PAIR)).toEqual([]);
    expect(markup).not.toContain("30 of 60");
    expect(markup).not.toContain("49 of 100");
    expect(markup).not.toContain("1 of 3");
    // The suppressed state prints NO zero and NO extra sentence in place of the dropped pair (AC-10).
    expect(markup).not.toContain('title="0 of 0');
    expect(markup).not.toMatch(/title="[^"]*withheld[^"]*of[^"]*"/i);
  });

  it("the dropped pair costs the row NOTHING else — figure, chip and tone are intact (AC-10)", async () => {
    const b = await readBreakdown(districtScope, DIFF_TERM, DIFF_ANNUAL);
    const markup = renderLive(b, "DISTRICT");
    // The DEMO chip is a provenance marker, not a count pair: it must survive the defence.
    expect(markup).toContain(">DEMO<");
    expect(markup).toContain("Amenfiman SHS");
    // A published cell with no tooltip is a bare <span class=…>80.0%</span> — never `title=""`.
    expect(markup).not.toContain('title=""');
    expect(markup).not.toContain("undefined");
  });
});

/* ═══════════ R-A · 2 · THE PREDICATE: UNDER- AND OVER-SUPPRESSION (AC-5, 6, 7) ═══════════════════ */

describe("R-A · the predicate is Σ(withheld headcount) < SMALL_CELL_THRESHOLD, exactly", () => {
  it("ZERO withheld rows: every count pair is present (AC-7)", () => {
    const rows = [schoolRow("Five", 5, 5), schoolRow("Fifty", 50, 50)];
    const markup = renderTable(rows, "DISTRICT", totalOf(rows));
    expect(markup).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(pairsIn(markup, PLC_PAIR).length).toBe(3); // two children + the total row
    expect(pairsIn(markup, CPD_PAIR).length).toBe(3);
    expect(markup).toContain("2 of 55 teachers met the national CPD requirement");
  });

  it("ONE withheld row (3): the whole column's pairs drop (AC-3)", () => {
    const rows = [schoolRow("Three", 3, 3), schoolRow("Fifty", 50, 50)];
    const markup = renderTable(rows, "DISTRICT", totalOf(rows));
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(pairsIn(markup, PLC_PAIR)).toEqual([]);
    expect(pairsIn(markup, CPD_PAIR)).toEqual([]);
    expect(markup).toContain("2.0%"); // the 50-teacher sibling's percentage is untouched
  });

  it("TWO withheld rows summing BELOW the threshold (2 + 2 = 4): dropped (AC-6)", () => {
    const rows = [
      schoolRow("Two-a", 2, 2),
      schoolRow("Two-b", 2, 2),
      schoolRow("Fifty", 50, 50),
    ];
    const markup = renderTable(rows, "DISTRICT", totalOf(rows));
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    // 4 < 5: two NAMED em-dashed rows whose combined roll is still a small cell.
    expect(pairsIn(markup, PLC_PAIR)).toEqual([]);
    expect(pairsIn(markup, CPD_PAIR)).toEqual([]);
  });

  it("⚠ TWO withheld rows summing AT/ABOVE the threshold (3 + 4 = 7): pairs KEPT (AC-5)", () => {
    const rows = [
      schoolRow("Three", 3, 3),
      schoolRow("Four", 4, 4),
      schoolRow("Fifty", 50, 50),
    ];
    const markup = renderTable(rows, "DISTRICT", totalOf(rows));
    // The two small cells keep their PRIMARY em-dash…
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    // …and the differenced residual (7 teachers across 2 rows) isolates nobody, so NO over-suppression.
    expect(markup).toContain("1 of 50 teachers met the national CPD requirement");
    expect(markup).toContain("1 of 50 teachers take part in a PLC");
    expect(markup).toContain("3 of 57 teachers met the national CPD requirement");
    expect(pairsIn(markup, CPD_PAIR).length).toBe(2); // the 50 and the total; the two smalls are em-dash
  });

  it("the boundary of the SUM is the same shared predicate: 4 drops, 5 keeps", () => {
    // 2 + 2 = 4 → drop (above). 2 + 3 = 5 → keep. One teacher's difference, on one read each.
    const keep = [schoolRow("Two", 2, 2), schoolRow("Three", 3, 3), schoolRow("Fifty", 50, 50)];
    const markupKeep = renderTable(keep, "DISTRICT", totalOf(keep));
    expect(entityHeadcountDisclosesIndividual(2 + 3)).toBe(false);
    expect(markupKeep).toContain("1 of 50 teachers met the national CPD requirement");

    const drop = [schoolRow("Two", 2, 2), schoolRow("Two-b", 2, 2), schoolRow("Fifty", 50, 50)];
    expect(entityHeadcountDisclosesIndividual(2 + 2)).toBe(true);
    expect(pairsIn(renderTable(drop, "DISTRICT", totalOf(drop)), CPD_PAIR)).toEqual([]);
  });

  it("the UNATTRIBUTED bucket is in the differencing sum, and loses its pair too", () => {
    // The `()` row participates in Σchildren ≡ total, so a small unattributed bucket is differenced
    // exactly like a named child — and the defence must cover its own cell as well.
    const children = [schoolRow("Fifty", 50, 50)];
    const unattributed = schoolRow("", 3, 3, { childId: null, name: null });
    const markup = renderTable(
      children,
      "DISTRICT",
      totalOf([...children, unattributed]),
      unattributed,
    );
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(pairsIn(markup, CPD_PAIR)).toEqual([]);
    expect(pairsIn(markup, PLC_PAIR)).toEqual([]);
  });

  it("a row that is ABSENT (not withheld) does not fire the predicate — no over-suppression", () => {
    // A 3-teacher school with NO sourced threshold renders the ⚠ NTC absence, not the privacy em-dash,
    // and contributes nothing to the total's Σthreshold — so there is nothing to difference on the CPD
    // cut and its pairs must stay. Its TERM cell IS withheld, so the PLC cut's pairs drop. The ruling's
    // predicate says "passed every data-presence check AND is small"; this is that clause, both ways.
    const rows = [
      schoolRow("Unsourced-three", 3, 3, {
        plcThreshold: null,
        plcThresholdRows: 0,
        cpdCompliance: null,
      }),
      schoolRow("Fifty", 50, 50),
    ];
    const markup = renderTable(rows, "DISTRICT", totalOf(rows));
    expect(markup).toContain(ABSENT_NTC_TITLE);
    expect(markup).toContain("1 of 50 teachers met the national CPD requirement");
    expect(pairsIn(markup, PLC_PAIR)).toEqual([]);
  });
});

/* ═══════════ R-A · 3 · THE TWO CUTS ARE GATED INDEPENDENTLY (AC-4) ══════════════════════════════ */

describe("R-A · each cut is gated on its OWN roll, independently", () => {
  it("ANNUAL-small / TERM-large: the CPD pairs drop, the PLC pairs stay (AC-4)", () => {
    const rows = [schoolRow("Annual-small", 40, 3), schoolRow("Fifty", 50, 50)];
    const markup = renderTable(rows, "DISTRICT", totalOf(rows));
    expect(pairsIn(markup, CPD_PAIR)).toEqual([]);
    expect(markup).toContain("1 of 40 teachers take part in a PLC");
    expect(markup).toContain("1 of 50 teachers take part in a PLC");
    expect(markup).toContain("2 of 90 teachers take part in a PLC"); // the total's pair survives
  });

  it("…and symmetrically: TERM-small / ANNUAL-large drops only the PLC pairs (AC-4)", () => {
    const rows = [schoolRow("Term-small", 2, 40), schoolRow("Fifty", 50, 50)];
    const markup = renderTable(rows, "DISTRICT", totalOf(rows));
    expect(pairsIn(markup, PLC_PAIR)).toEqual([]);
    expect(markup).toContain("1 of 40 teachers met the national CPD requirement");
    expect(markup).toContain("2 of 90 teachers met the national CPD requirement");
  });
});

/* ═══════════ R-A · 4 · TIER BEHAVIOUR AND RLS ISOLATION (AC-8, AC-26) ═══════════════════════════ */

describe("R-A · tiers, and the officer's own subtree only", () => {
  it("REGION and NATIONAL with all-large children: every pair present (AC-8)", async () => {
    for (const [label, scope] of [
      ["REGION", regionScope],
      ["NATIONAL", nationalScope],
    ] as const) {
      const b = await readBreakdown(scope, CLEAN_TERM, CLEAN_ANNUAL);
      const markup = renderLive(b, "REGION");
      expect(pairsIn(markup, CPD_PAIR).length, label).toBeGreaterThan(0);
      expect(pairsIn(markup, PLC_PAIR).length, label).toBeGreaterThan(0);
    }
    // …and at DISTRICT too, on the same read: nothing anywhere is below the threshold.
    const d = await readBreakdown(districtScope, CLEAN_TERM, CLEAN_ANNUAL);
    const markup = renderLive(d, "DISTRICT");
    expect(markup).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).toContain("30 of 60 teachers met the national CPD requirement");
    expect(markup).toContain("42 of 85 teachers met the national CPD requirement");
  });

  it("⚠ AC-26: a tiny school in ANOTHER district does not reach the officer's read", async () => {
    const b = await readBreakdown(districtScope, TINY_TERM, TINY_ANNUAL);
    // The officer's subtree: two schools, both ≥5. The 3-teacher Takoradi SHS is outside it.
    expect(b.children.map((r) => r.name).sort()).toEqual([BIG.name, MID.name]);
    expect(allRows(b).some((r) => r.name === OUTSIDE.name)).toBe(false);
    expect(b.total.plcAnnualHeadcount).toBe(85); // 60 + 25 — the outside 3 is NOT in the sum
    const markup = renderLive(b, "DISTRICT");
    // No row of this read is withheld, so the pairs stay: the differencing sum is computed over the
    // officer's OWN rows only. A leak of the sibling jurisdiction would have suppressed this column.
    expect(markup).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).toContain("42 of 85 teachers met the national CPD requirement");
  });

  it("…while the REGION officer, who CAN see it, loses the pairs — the predicate is headcount-keyed", async () => {
    // Independent scrutiny of the amended assertion in qa-cpd-small-entity-arm.test.ts: the defence
    // fires at REGION tier only because a DISTRICT child is itself a <5-teacher entity, and it fires
    // for that reason alone — removing that one row from the same children restores every pair.
    const b = await readBreakdown(regionScope, TINY_TERM, TINY_ANNUAL);
    const sekondi = named(b, "Sekondi-Takoradi Metro");
    expect(sekondi.plcAnnualHeadcount).toBe(3);
    expect(sekondi.plcTermHeadcount).toBe(3);
    expect(pairsIn(renderLive(b, "REGION"), CPD_PAIR)).toEqual([]);

    const withoutTiny: ChildBreakdown = {
      ...b,
      children: b.children.filter((r) => r.name !== "Sekondi-Takoradi Metro"),
    };
    expect(pairsIn(renderLive(withoutTiny, "REGION"), CPD_PAIR).length).toBeGreaterThan(0);
  });
});

/* ═══════════ R-B · THE SINGLETON SUMS, AND THE `== 1` BOUNDARY (AC-11…16) ═══════════════════════ */

const SUM_KEYS = [
  "pointsTotal",
  "mandatory",
  "specialised",
  "recommended",
  "plcEarnedPoints",
] as const;

describe("R-B · a sum over exactly one teacher IS that teacher's record", () => {
  it("M = 1: all five sums are WITHHELD with the payload dropped (AC-11, AC-15)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, M1_ANNUAL));
    expect(panel.headcount).toBe(1);
    for (const key of SUM_KEYS) {
      const figure = panel[key] as StatusValue;
      expect(figure.status, key).toBe("WITHHELD");
      // ⚠ REPLACED, never spread: the value must not survive for a `?? 0` fallback to print.
      expect(figure.value, key).toBeUndefined();
    }
    // The exact record that would otherwise have been published, teacher by teacher.
    const markup = renderPanel(panel);
    for (const pts of ["18 pts", "10 pts", "5 pts", "3 pts", "12 pts"])
      expect(markup, pts).not.toContain(pts);
    // …and never a ZERO in place of a withholding. (Anchored, so R-F4's "20 pts" is not a match.)
    expect(markup).not.toMatch(/(^|[^0-9.])0 pts/);
  });

  it("⚠ M = 2, 3 and 4: the same five sums are PUBLISHED — the boundary is `== 1` (AC-12)", async () => {
    for (const [m, period] of [
      [2, M2_ANNUAL],
      [3, M3_ANNUAL],
      [4, M4_ANNUAL],
    ] as const) {
      const panel = okValue(await getTeacherCpd(districtScope, null, period));
      expect(panel.headcount, `M=${m}`).toBe(m);
      for (const key of SUM_KEYS) {
        const figure = panel[key] as StatusValue;
        expect(figure.status, `M=${m} ${key}`).not.toBe("WITHHELD");
        expect(figure.value, `M=${m} ${key}`).toBe(
          key === "plcEarnedPoints"
            ? 12 * m
            : key === "pointsTotal"
              ? 18 * m
              : key === "mandatory"
                ? 10 * m
                : key === "specialised"
                  ? 5 * m
                  : 3 * m,
        );
      }
      // …and the per-teacher MEANS/RATES are still withheld at M=2..4 (#403, unchanged).
      expect((panel.pointsMean as StatusRate).status, `M=${m}`).toBe("WITHHELD");
      expect(panel.threshold.status, `M=${m}`).toBe("WITHHELD");
      // ⚠ BEHAVIOURAL guard on the wrapper's own neutrality (the superseded static check in
      // oversight-cpd.test.ts only pins the constructor's NAME): `plcEarnedPoints` is built with
      // `plcValue`, so it is MEASURED and UN-CHIPPED even in the DEMO state, while the NTC-sourced
      // sums beside it ARE chipped. A swap to `ntcValue` inside the wrapper would flip this.
      expect(panel.plcEarnedPoints.status, `M=${m}`).toBe("MEASURED");
      expect(panel.pointsTotal.status, `M=${m}`).toBe("DEMO");
    }
  });

  it("the reconciliation caption is NOT rendered at M = 1 (AC-14)", async () => {
    const one = okValue(await getTeacherCpd(districtScope, null, M1_ANNUAL));
    expect(one.categoriesReconcile).toBe(false);
    expect(renderPanel(one)).not.toContain("Mandatory + Specialised + Recommended");
    // …and it IS rendered at M=2, where the three sums are published and really do reconcile.
    const two = okValue(await getTeacherCpd(districtScope, null, M2_ANNUAL));
    expect(two.categoriesReconcile).toBe(true);
    expect(renderPanel(two)).toContain(
      "Mandatory + Specialised + Recommended = 36 total CPD points this year.",
    );
  });

  it("an already-ABSENT sum stays ABSENT at M = 1 — never relabelled WITHHELD (AC-13)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, GATE1_ANNUAL));
    expect(panel.headcount).toBe(1);
    expect(panel.ntcProvenance).toBe("ABSENT");
    // The NTC half does not exist: "we cannot see it" must not become "we are protecting someone".
    for (const key of ["pointsTotal", "mandatory", "specialised", "recommended"] as const)
      expect((panel[key] as StatusValue).status, key).toBe("ABSENT");
    // plc_earned_points_total is NOT under the sourcing gate, so it DOES exist — and at M=1 it is
    // that one teacher's observed PLC record, so this one is withheld (AC-15).
    expect(panel.plcEarnedPoints.status).toBe("WITHHELD");
    expect(panel.plcEarnedPoints.value).toBeUndefined();
    const markup = renderPanel(panel);
    expect(markup).toContain(ABSENT_NTC_TITLE);
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).not.toContain("12 pts");
  });

  it("a NULL headcount does not trigger the singleton gate — it fails OPEN (AC-13)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, NULLHC_ANNUAL));
    expect(panel.headcount).toBe(0); // the stated roll is unknown → 0, not a measured 1
    for (const key of SUM_KEYS)
      expect((panel[key] as StatusValue).status, key).not.toBe("WITHHELD");
    expect(panel.pointsTotal.value).toBe(18);
  });

  it("at M = 1 the panel says WITHHELD FOR PRIVACY, never 'we have no data' (AC-16)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, M1_ANNUAL));
    expect(panel.smallEntityWithheld).toBe(true);
    const markup = renderPanel(panel);
    expect(markup).toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    expect(markup).toContain("withheld, not zero");
    expect(markup).toContain("per-teacher CPD figures are withheld");
    // ⚠ ONE reason, not two: at a <5 ROLL the roll sentence is the true one, so R-B''s EARNER sentence
    // must NOT also appear (the two caveats are mutually exclusive on the headcount — Quinn F1 fix).
    expect(markup).not.toContain("The CPD-points mean is withheld");
    expect(markup).toContain(`fewer than ${SMALL_CELL_THRESHOLD} teachers are on roll this year`);
    // The privacy sentence is the one that says the figure EXISTS; the NTC absence must not appear
    // on this panel at all, because every NTC column here IS sourced.
    expect(markup).not.toContain(ABSENT_NTC_TITLE);
  });

  it("the singleton gate is documented as an IDENTITY, not a second small-cell threshold (AC-25)", () => {
    const code = readCode("lib/oversight/cpd.ts");
    expect(code).toMatch(/annualSingleton\s*=\s*annualAllHeadcount !== null &&\s*annualAllHeadcount === 1/);
    // It must NOT be spelled as a threshold comparison, and must not shadow SMALL_CELL_THRESHOLD.
    expect(code).not.toMatch(/annualAllHeadcount\s*<\s*[0-9]/);
    expect(code).not.toMatch(/SMALL_CELL_THRESHOLD\s*[-+]/);
    // The sums are wrapped at the RETURN SITE, one wrapper each — never a spread of the figure.
    expect((code.match(/withholdSingletonSum\(/g) ?? []).length).toBe(5); // the five sums, no more
    expect(code).toMatch(/const withholdSingletonSum = \(figure: StatusValue\): StatusValue =>/);
    expect(code).toMatch(/if \(!annualSingleton \|\| figure\.status === "ABSENT"\) return figure;/);
    expect(code).toMatch(/return \{ status: "WITHHELD" \};/);
    expect(code).not.toMatch(/\.\.\.figure/);
  });
});

/* ═══════════ R-B' · THE MEAN'S DIVISOR IS A SUBPOPULATION (AC-17…21) ════════════════════════════ */

describe("R-B' · pointsMean is withheld when its OWN divisor is a small cell", () => {
  it("40 on roll, 2 earners: pointsMean is WITHHELD although the headcount is large (AC-17)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, E2_ANNUAL));
    expect(panel.headcount).toBe(40);
    expect(panel.pointsMean.status).toBe("WITHHELD");
    expect(panel.pointsMean.rate).toBeUndefined();
    expect(panel.pointsMean.den).toBeUndefined();
    expect(panel.pointsMean.num).toBeUndefined();
    expect(panel.pointsMean.bySex).toBeUndefined();
    // The headcount-keyed figures are NOT withheld — 40 on roll is not a small cell.
    expect(panel.thresholdRate.status).not.toBe("WITHHELD");
    expect(panel.threshold.status).not.toBe("WITHHELD");
    const markup = renderPanel(panel);
    expect(markup).not.toContain("360"); // 720 ÷ 2 — the 2-person mean
    expect(markup).not.toContain("averaged over the 2 teachers");
  });

  /**
   * QUINN F1 — RESOLVED. The R-B' withholding no longer re-uses #403's ANNUAL caveat, whose sentence was
   * "fewer than {SMALL_CELL_THRESHOLD} teachers are on roll this year". That sentence is FALSE here:
   * 40 teachers are on roll and the panel SAYS SO two lines above ("1 of 40 teachers met the national
   * CPD requirement"). R-B' withholds on the EARNER count, not on the roll, so the caveat must state
   * the earner reason. This is the same defect class #403 already fixed once for the two period cuts
   * (Dex F1 — "the caveat must NOT misstate the entity's size next to the PUBLISHED annual figures",
   * qa-cpd-small-entity-arm.test.ts). Expected fix: a third caveat line keyed on the divisor gate, e.g.
   * "the mean is withheld — fewer than 5 teachers here earned any CPD points this year".
   */
  it("F1 · the caveat must not claim a <5 ROLL when the ROLL is 40 (honesty, AC-16/AC-10)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, E2_ANNUAL));
    expect(panel.headcount).toBe(40);
    expect(panel.pointsMean.status).toBe("WITHHELD");
    const markup = renderPanel(panel);
    // The panel states the 40-teacher roll as a measured fact…
    expect(markup).toContain("1 of 40 teachers met the national CPD requirement");
    // …so it must not, on the same screen, give "<5 on roll" as the reason for the withholding.
    expect(markup).not.toContain(
      `fewer than ${SMALL_CELL_THRESHOLD} teachers are on roll this year`,
    );
    // …and the withholding is STATED, with its true reason — the EARNER count, not the roll. (Deleting
    // every caveat would also satisfy the assertion above; this one makes that fix inadmissible.)
    expect(markup).toContain("The CPD-points mean is withheld for this district");
    expect(markup).toContain(
      `fewer than ${SMALL_CELL_THRESHOLD} teachers here earned any CPD this year`,
    );
    expect(markup).toContain("withheld, not zero");
  });

  it("40 on roll, 30 earners: pointsMean publishes normally (AC-18)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, E30_ANNUAL));
    expect(panel.pointsMean.status).toBe("DEMO");
    expect(panel.pointsMean.den).toBe(30);
    expect(panel.pointsMean.rate).toBeCloseTo(720 / 30, 12);
    expect(panel.smallEntityWithheld).toBe(false);
    expect(renderPanel(panel)).toContain("averaged over the 30 teachers");
  });

  it("the divisor gate reuses SMALL_CELL_THRESHOLD, applied to the EARNER count (AC-18)", () => {
    const code = readCode("lib/oversight/cpd.ts");
    expect(code).toMatch(
      /earnersAll\s*=\s*annualAll \? num\(annualAll\.points_teachers\) : null/,
    );
    expect(code).toMatch(
      /pointsMeanDivisorSmall\s*=\s*\n?\s*earnersAll !== null && entityHeadcountDisclosesIndividual\(earnersAll\)/,
    );
    expect(code).toMatch(/pointsMean: withholdSmall\(pointsMean, annualSmall \|\| pointsMeanDivisorSmall\)/);
    expect(code).not.toMatch(/points_teachers\s*<\s*[0-9]/);
  });

  it("a ZERO or NULL earner count is ABSENT, never WITHHELD (AC-20)", async () => {
    for (const [label, period] of [
      ["0 earners", E0_ANNUAL],
      ["NULL points", ENULL_ANNUAL],
    ] as const) {
      const panel = okValue(await getTeacherCpd(districtScope, null, period));
      expect(panel.headcount, label).toBe(40);
      expect(panel.pointsMean.status, label).toBe("ABSENT");
      // "we cannot divide" is a data absence and keeps its own sentence; nothing was withheld here.
      expect(panel.smallEntityWithheld, label).toBe(false);
      expect(renderPanel(panel), label).not.toContain(SMALL_ENTITY_DISCLOSURE_TITLE);
    }
  });

  it("the earner gate is COMPLEMENTARY — one small sex drops BOTH sexed means (R-B'.1, AC-28/29)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, SEX_ANNUAL));
    // Both sexes are 20 ON ROLL, so #403's headcount rule does not touch the split; the PARENT mean
    // publishes (28 earners total ≥ 5)…
    expect(panel.pointsMean.status).toBe("DEMO");
    expect(panel.pointsMean.den).toBe(28);
    // …but the women's EARNER count is 3 — a small cell behind a large headcount — so BOTH sexed
    // sub-figures are dropped (complementary), not the women's alone: publishing the men's mean beside
    // the parent earner divisor would narrow the withheld women's mean to a tiny candidate set.
    expect(panel.pointsMean.bySex).toBeUndefined();
    // The OTHER sexed figures divide by teacher_headcount (20 each), so they are untouched (AC-21).
    expect(panel.thresholdRate.bySex?.female.status).toBe("DEMO");
    expect(panel.thresholdRate.bySex?.male.status).toBe("DEMO");
    expect(panel.mandatoryCov.bySex?.female.status).toBe("DEMO");

    const markup = renderPanel(panel);
    // No pointsMean parity row at all: neither the women's 33.33 (100 ÷ 3) nor the men's mean prints,
    // and there is no gap sentence computed from either.
    expect(markup).not.toContain("33.33");
    expect(markup).not.toMatch(/A gap of [\d.]+ CPD points/);
    // The parent mean is still stated with its own 28-earner divisor (not withheld).
    expect(markup).toContain("averaged over the 28 teachers");
    // ⚠ THE WHOLE pointsMean PARITY ROW IS GONE — so no MEN's figure is on screen to difference the
    // women's out of the parent (the point of the complementary rule). Asserted on the row's own label,
    // because "20 pts" is also R-F4's statutory constant and would mask a leaked men's mean.
    expect(markup).not.toContain("mean CPD points against men");
    // …while the HEADCOUNT-gated parity rows beside it still render: the drop is scoped to the one
    // figure with a subpopulation divisor, not a blanket loss of the sex split (AC-21/AC-30).
    expect(markup).toContain("Women against men meeting the national CPD requirement");
    /**
     * ⚠ QUINN F5 — OPEN (recorded, not a ruling violation). R-B'.1's drop is SILENT: nothing on the
     * panel says the split was withheld, and `smallEntityWithheld` stays false, because the drop is an
     * OMISSION of `bySex` rather than a `WITHHELD` status. The sexed HEADCOUNT rule states itself
     * (`suppressionCaveat`), and `suppression.ts` keeps a suppressed sex row precisely so a surface
     * never "silently drops a row, which would read as 'no female teachers'". ACs 28-30 do not require
     * a sentence, so this is characterised, not failed — flip these two lines if Kofi adds the caveat.
     */
    expect(panel.smallEntityWithheld).toBe(false);
    expect(panel.suppressionCaveat).toBeNull();
  });

  it("the gate is TWO-SIDED: a small MEN's earner count drops the split too (AC-29)", async () => {
    // The mirror of the case above. `sexEarnerDisclosive` is applied to BOTH sexes; a one-sided gate
    // passes every other test in this file, so this fixture is the only thing that catches it.
    const panel = okValue(await getTeacherCpd(districtScope, null, SEX_M_ANNUAL));
    expect(panel.pointsMean.status).toBe("DEMO");
    expect(panel.pointsMean.den).toBe(28);
    expect(panel.pointsMean.bySex).toBeUndefined();
    const markup = renderPanel(panel);
    expect(markup).not.toContain("mean CPD points against men");
    // 500 ÷ 25 = 20.0 — the published WOMEN's mean that would have narrowed the men's 3-person cell.
    expect(markup).toContain("averaged over the 28 teachers");
  });

  it("a sex whose earner count is 0/NULL is ABSENT and does NOT trigger the complementary drop (AC-29)", async () => {
    // SEX_ABSENT: 20F/20M on roll, women earners 0 (ABSENT, not a 1..4 small cell), men earners 25.
    const panel = okValue(await getTeacherCpd(districtScope, null, SEX_ABSENT_ANNUAL));
    expect(panel.pointsMean.status).toBe("DEMO");
    // The women's sub-figure is a genuine data-absence; the men's publishes — no complementary drop,
    // because an absent sex exposes no small published cell to protect (never relabel a data-absence).
    expect(panel.pointsMean.bySex).toBeDefined();
    expect(panel.pointsMean.bySex!.female.status).toBe("ABSENT");
    expect(panel.pointsMean.bySex!.male.status).toBe("DEMO");
    expect(panel.pointsMean.bySex!.male.den).toBe(25);
  });

  it("at both sexes' earner counts ≥ 5 the split publishes for both (AC-29)", async () => {
    // SEX_OK: 20F/20M on roll, women earners 10, men earners 12 — both above the threshold.
    const panel = okValue(await getTeacherCpd(districtScope, null, SEX_OK_ANNUAL));
    expect(panel.pointsMean.status).toBe("DEMO");
    expect(panel.pointsMean.bySex).toBeDefined();
    expect(panel.pointsMean.bySex!.female.status).toBe("DEMO");
    expect(panel.pointsMean.bySex!.male.status).toBe("DEMO");
    expect(panel.pointsMean.bySex!.female.den).toBe(10);
    expect(panel.pointsMean.bySex!.male.den).toBe(12);
  });

  it("dropping the split never mutates the parent mean or the Σ sums (AC-30)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, SEX_ANNUAL));
    // Parent published and its divisor intact; the all-category points total is the full Σ (byte-exact).
    expect(panel.pointsMean.status).toBe("DEMO");
    expect(panel.pointsMean.den).toBe(28);
    expect(panel.pointsMean.bySex).toBeUndefined();
    expect(panel.pointsTotal.status).toBe("DEMO");
    expect(panel.pointsTotal.value).toBe(600);
  });

  it("pointsMean is the ONLY surfaced figure gated on a subpopulation divisor (AC-21)", () => {
    const code = readCode("lib/oversight/cpd.ts");
    // The three covs and the threshold rate take `headcount` — the full roll — as their denominator.
    expect(code).toMatch(/thresholdRate = withParity\(\s*ntcRate\(\s*annualAll \? num\(annualAll\.threshold\) : null,\s*count\(annualAll\?\.threshold_rows\),\s*headcount === 0 \? null : headcount,/);
    const covBlock = code.slice(code.indexOf("const covRate ="), code.indexOf("const mandatorySum"));
    expect(covBlock).toContain("headcount === 0 ? null : headcount,");
    expect(covBlock).not.toContain("points_teachers");
    expect(covBlock).not.toContain("earners");
    // …and they are gated on `annualSmall` alone, never on the earner count.
    for (const key of ["mandatoryCov", "specialisedCov", "recommendedCov"])
      expect(code).toMatch(new RegExp(`${key}", "[a-z_]+", "[a-z_]+"\\),\\s*annualSmall,`));
    expect(code).toMatch(/thresholdRate: withholdSmall\(thresholdRate, annualSmall\)/);
    expect(code).toMatch(/plcCoverage: withholdSmall\(plcCoverage, termSmall\)/);
    expect(code).toMatch(/participation: withholdSmall\(participation, termSmall\)/);
    // The ONE subpopulation gate, named once.
    expect((code.match(/pointsMeanDivisorSmall/g) ?? []).length).toBe(2);
  });
});

/* ═══════════ R-F4 · THE STATUTORY CONSTANT, STATED STANDALONE (AC-22, 23, 24) ═══════════════════ */

describe("R-F4 · the national constant is public and is never withheld", () => {
  it("a fully-withheld singleton panel STILL states the national requirement (AC-22)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, M1_ANNUAL));
    expect(panel.ntcCpdTarget).toBe(20);
    expect(panel.pointsMean.status).toBe("WITHHELD");
    expect(panel.thresholdRate.status).toBe("WITHHELD");
    for (const key of ["mandatoryCov", "specialisedCov", "recommendedCov"] as const)
      expect((panel[key] as StatusRate).status, key).toBe("WITHHELD");
    const markup = renderPanel(panel);
    expect(markup).toContain("National CPD requirement:");
    expect(markup).toContain("20 pts");
  });

  it("…and so does an UNSOURCED, fully-withheld one — in every withholding state (AC-23)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, GATE1_ANNUAL));
    expect(panel.ntcCpdTarget).toBe(20);
    expect(renderPanel(panel)).toContain("National CPD requirement:");
    // It is a CONSTANT on the type, with no WITHHELD state to reach: `ntcCpdTarget` is a number.
    const code = readCode("lib/oversight/cpd.ts");
    expect(code).toMatch(/ntcCpdTarget: singleTarget\("ntc_target_values", "ntc_target"\)/);
    expect(code).not.toMatch(/withholdSmall\([^)]*ntcCpdTarget/);
    expect(code).not.toMatch(/withholdSingletonSum\([^)]*ntcCpdTarget/);
  });

  it("the standalone line appears on an ordinary large panel too, exactly once (AC-23)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, DIFF_TERM, DIFF_ANNUAL));
    const markup = renderPanel(panel);
    expect((markup.match(/National CPD requirement:/g) ?? []).length).toBe(1);
    // …and it is omitted when the subtree does not agree on one value (the reader returns null).
    const unsourced = okValue(await getTeacherCpd(districtScope, null, NULLHC_ANNUAL));
    expect(unsourced.ntcCpdTarget).toBe(20);
    const mixed = okValue(await getTeacherCpd(districtScope, null, E0_ANNUAL));
    expect(mixed.ntcCpdTarget).toBe(20);
  });

  it("annualPlcTarget is NOT force-surfaced — it stays inside the plcTargetMet count (AC-24)", async () => {
    const panel = okValue(await getTeacherCpd(districtScope, null, M1_ANNUAL));
    expect(panel.annualPlcTarget).toBe(8);
    const markup = renderPanel(panel);
    // It appears ONCE, inside B4's sentence, and never as a line of its own.
    expect((markup.match(/8 PLC pts/g) ?? []).length).toBe(1);
    expect(markup).toContain("met their own PLC target (8 PLC pts).");
    expect(markup).not.toMatch(/PLC target:\s*<span[^>]*>8/);
    const visuals = readCode("components/oversight/cpd-visuals.tsx");
    expect(visuals).not.toMatch(/National PLC (requirement|target)/);
  });
});

/* ═══════════ CROSS-CUTTING · PRESENTATION-ONLY, DETERMINISM, NO INDIVIDUALS (AC-25, 27) ═════════ */

describe("all four fixes are presentation/read-layer only", () => {
  it("the reader is UNTOUCHED by the differencing defence (AC-9, AC-25)", () => {
    const reader = readCode("lib/oversight/breakdown.ts");
    // The flags, the predicate and the omit-pair concept exist ONLY in the component.
    for (const token of [
      "suppressPlcCovPairs",
      "suppressCpdPairs",
      "omitPair",
      "cutDiscloses",
      "entityHeadcountDisclosesIndividual",
    ])
      expect(reader, `breakdown.ts must not know about ${token}`).not.toContain(token);
    // And the reconciliation gate is still the one that decides the reading.
    expect(reader).toMatch(/reconciles/);
  });

  it("no new SQL, no schema change and no migration in the changed files (AC-25)", () => {
    const table = readCode("components/oversight/breakdown-table.tsx");
    const visuals = readCode("components/oversight/cpd-visuals.tsx");
    for (const code of [table, visuals])
      for (const forbidden of ["sql`", "alter table", "create table", "drop ", "db("])
        expect(code.toLowerCase()).not.toContain(forbidden);
    // The CPD reader's SQL is unchanged in shape: every new gate is computed in TypeScript from
    // columns the SELECT already read (no new column, no new filter).
    const cpd = readCode("lib/oversight/cpd.ts");
    expect(cpd).toMatch(/sum\(fpp\.cpd_points_teacher_count\)::bigint\s*as points_teachers/);
    expect((cpd.match(/from fact_plc_participation fpp/g) ?? []).length).toBe(2);
  });

  it("nothing selects a teacher id, a name or a row (AC-26)", () => {
    const cpd = readCode("lib/oversight/cpd.ts");
    for (const forbidden of [
      "teacher_id",
      "staff_profile",
      "full_name",
      "ntc_licence",
      "limit 1",
    ])
      expect(cpd.toLowerCase(), forbidden).not.toContain(forbidden);
    // Every figure is an aggregate: the SELECT is sum()/count() only, grouped by sex.
    expect(cpd).toMatch(/group by fpp\.sex/);
  });

  it("determinism: identical ETL output → byte-identical reads and markup (AC-27)", async () => {
    for (const file of [
      "components/oversight/breakdown-table.tsx",
      "components/oversight/cpd-visuals.tsx",
      "lib/oversight/cpd.ts",
    ]) {
      const code = readCode(file);
      for (const forbidden of ["Math.random", "Date.now", "new Date("])
        expect(code, `${file} must not use ${forbidden}`).not.toContain(forbidden);
    }
    const first = await readBreakdown(districtScope, DIFF_TERM, DIFF_ANNUAL);
    const second = await readBreakdown(districtScope, DIFF_TERM, DIFF_ANNUAL);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(renderLive(second, "DISTRICT")).toBe(renderLive(first, "DISTRICT"));

    const p1 = okValue(await getTeacherCpd(districtScope, null, M1_ANNUAL));
    const p2 = okValue(await getTeacherCpd(districtScope, null, M1_ANNUAL));
    expect(JSON.stringify(p2)).toBe(JSON.stringify(p1));
    expect(renderPanel(p2)).toBe(renderPanel(p1));
  });

  it("the threshold is still ONE constant, reused by every new gate (AC-25)", () => {
    expect(SMALL_CELL_THRESHOLD).toBe(5);
    const table = readCode("components/oversight/breakdown-table.tsx");
    // Five call sites: the two cells' own-withhold checks, the two per-cut withheld predicates, and
    // the one applied to the differenced SUM. No sixth copy of the rule, and no fresh literal.
    expect((table.match(/entityHeadcountDisclosesIndividual\(/g) ?? []).length).toBe(5);
    expect(table).not.toMatch(/< SMALL_CELL_THRESHOLD/);
    expect(table).not.toMatch(/<\s*5\b/);
  });
});
