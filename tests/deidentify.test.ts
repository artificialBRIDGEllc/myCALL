import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ScoreResult } from "../src/core/types.js";
import {
  assertNoIdentifierPatterns,
  DeidentificationError,
  deidentifyScoreResult,
  pseudonymize,
} from "../src/engine/deidentify.js";
import { scoreCall } from "../src/engine/score.js";
import { medicareRubric } from "../src/rubrics/index.js";
import { sampleTranscript } from "../src/rubrics/sample-call.js";

// Everything below is synthetic. No real call, name, number or recording is used.
const KEY = "k".repeat(40);

// Identifiers planted into every free-text field of the result.
const PLANTED = {
  name: "Maria Gonzalez",
  mbi: "1EG4-TE5-MK73",
  ssn: "123-45-6789",
  phone: "(555) 123-4567",
  dob: "04/12/1951",
  email: "maria.gonzalez@example.com",
  street: "742 Evergreen Terrace",
  agent: "Dana Whitfield",
  pharmacy: "Riverside Pharmacy",
  card: "4111 1111 1111 1111",
};
const ALL_PLANTED = Object.values(PLANTED);

const SYNTH_CALL = { id: "call-2026-0001-maria-gonzalez", createdAt: "2026-11-24T15:30:00.000Z" };

async function plantedResult(): Promise<ScoreResult> {
  const base = await scoreCall({ rubric: medicareRubric, transcript: sampleTranscript, reviewer: null });
  const r: ScoreResult = structuredClone(base);
  r.summary = `${PLANTED.name} (MBI ${PLANTED.mbi}) called from ${PLANTED.phone}.`;
  r.callOutcome = `Enrolled; DOB ${PLANTED.dob}; lives at ${PLANTED.street}.`;
  r.aiError = `provider failed for ${PLANTED.email}`;
  r.strengths = [{ point: `Agent ${PLANTED.agent} was warm with ${PLANTED.name}`, utteranceId: 3, betterPhrasing: PLANTED.ssn }];
  r.improvements = [{ point: `Ask about ${PLANTED.pharmacy}`, utteranceId: 4, betterPhrasing: PLANTED.card }];
  r.criteria = r.criteria.map((c) => ({
    ...c,
    rationale: `${PLANTED.name} said her SSN is ${PLANTED.ssn}`,
    coaching: `Mention ${PLANTED.street}`,
    evidence: [{ utteranceId: 1, start: 0, end: 4, role: "customer" as const, quote: `${PLANTED.name} ${PLANTED.phone}` }],
  }));
  r.extracted = [
    { field: "call_reason", label: "Reason for call", value: `${PLANTED.name} wants a new plan`, utteranceId: 2 },
    { field: "pharmacy", label: "Preferred pharmacy", value: PLANTED.pharmacy, utteranceId: 5 },
    { field: "budget", label: "Budget / cost sensitivity", value: null, utteranceId: null },
  ];
  return r;
}

describe("deidentifyScoreResult", () => {
  it("drops every planted identifier from every free-text field", async () => {
    const r = await plantedResult();
    const out = deidentifyScoreResult(SYNTH_CALL, r, medicareRubric, { pseudonymKey: KEY });
    const json = JSON.stringify(out).toLowerCase();
    for (const secret of ALL_PLANTED) expect(json).not.toContain(secret.toLowerCase());
    // the call id carried a name too
    expect(json).not.toContain("maria");
    expect(json).not.toContain("gonzalez");
  });

  it("keeps what the AI needs: scores, statuses, ids, metrics", async () => {
    const r = await plantedResult();
    const out = deidentifyScoreResult(SYNTH_CALL, r, medicareRubric, { pseudonymKey: KEY });
    expect(out.rubricId).toBe(medicareRubric.id);
    expect(out.rubricVersion).toBe(medicareRubric.version);
    expect(out.score).toBe(r.score);
    expect(out.compliance).toBe(r.compliance);
    expect(out.criteria).toHaveLength(r.criteria.length);
    expect(out.criteria[0]).toMatchObject({ criterionId: r.criteria[0].criterionId, status: r.criteria[0].status, evidenceCount: 1 });
    expect(out.metrics.durationSec).toBe(r.metrics.durationSec);
    expect(out.year).toBe(2026);
  });

  it("reports which extract fields had a value but not the values", async () => {
    const r = await plantedResult();
    const out = deidentifyScoreResult(SYNTH_CALL, r, medicareRubric, { pseudonymKey: KEY });
    expect(out.extractedFields).toEqual([
      { field: "call_reason", populated: true },
      { field: "pharmacy", populated: true },
      { field: "budget", populated: false },
    ]);
  });

  it("emits only the allow-listed keys", async () => {
    const r = await plantedResult();
    const out = deidentifyScoreResult(SYNTH_CALL, r, medicareRubric, { pseudonymKey: KEY });
    expect(Object.keys(out).sort()).toEqual(
      [
        "callRef", "year", "rubricId", "rubricVersion", "score", "passed", "compliance", "criticalFailures",
        "needsReview", "criteria", "metrics", "customerSentiment", "extractedFields",
      ].sort(),
    );
    expect(Object.keys(out.criteria[0]).sort()).toEqual(
      ["criterionId", "status", "fraction", "earned", "maxPoints", "source", "late", "componentsFound", "evidenceCount"].sort(),
    );
  });

  it("fails closed on an id that is not in the rubric", async () => {
    const r = await plantedResult();
    r.criteria[0] = { ...r.criteria[0], criterionId: PLANTED.mbi };
    expect(() => deidentifyScoreResult(SYNTH_CALL, r, medicareRubric, { pseudonymKey: KEY })).toThrow(DeidentificationError);

    const r2 = await plantedResult();
    r2.extracted[0] = { ...r2.extracted[0], field: PLANTED.name };
    expect(() => deidentifyScoreResult(SYNTH_CALL, r2, medicareRubric, { pseudonymKey: KEY })).toThrow(/extract field/);

    const r3 = await plantedResult();
    r3.criticalFailures = [PLANTED.phone];
    expect(() => deidentifyScoreResult(SYNTH_CALL, r3, medicareRubric, { pseudonymKey: KEY })).toThrow(/criterion id/);
  });

  it("fails closed on a component id that is not in the rubric", async () => {
    const r = await plantedResult();
    const withComponents = r.criteria.findIndex((c) => (medicareRubric.criteria.find((k) => k.id === c.criterionId)?.components ?? []).length > 0);
    expect(withComponents).toBeGreaterThanOrEqual(0);
    r.criteria[withComponents] = { ...r.criteria[withComponents], componentsFound: [PLANTED.name] };
    expect(() => deidentifyScoreResult(SYNTH_CALL, r, medicareRubric, { pseudonymKey: KEY })).toThrow(/component id/);
  });

  it("fails closed on bad enums and numbers", async () => {
    const r = await plantedResult();
    expect(() => deidentifyScoreResult(SYNTH_CALL, { ...r, compliance: PLANTED.name as never }, medicareRubric, { pseudonymKey: KEY })).toThrow(DeidentificationError);
    expect(() => deidentifyScoreResult(SYNTH_CALL, { ...r, customerSentiment: PLANTED.name as never }, medicareRubric, { pseudonymKey: KEY })).toThrow(DeidentificationError);
    expect(() => deidentifyScoreResult(SYNTH_CALL, { ...r, score: Number.NaN }, medicareRubric, { pseudonymKey: KEY })).toThrow(DeidentificationError);
    expect(() => deidentifyScoreResult(SYNTH_CALL, { ...r, score: 101 }, medicareRubric, { pseudonymKey: KEY })).toThrow(DeidentificationError);
    const badMetrics = { ...r, metrics: { ...r.metrics, agentTalkPct: Number.POSITIVE_INFINITY } };
    expect(() => deidentifyScoreResult(SYNTH_CALL, badMetrics, medicareRubric, { pseudonymKey: KEY })).toThrow(/metric/);
  });

  it("refuses a result scored with a different rubric version", async () => {
    const r = await plantedResult();
    expect(() => deidentifyScoreResult(SYNTH_CALL, { ...r, rubricVersion: "0.0.0-other" }, medicareRubric, { pseudonymKey: KEY })).toThrow(/rubric version/);
  });

  it("refuses to run without a strong key", async () => {
    const r = await plantedResult();
    expect(() => deidentifyScoreResult(SYNTH_CALL, r, medicareRubric, { pseudonymKey: "short" })).toThrow(/pseudonymKey/);
    expect(() => deidentifyScoreResult(SYNTH_CALL, r, medicareRubric, { pseudonymKey: "" })).toThrow(/pseudonymKey/);
  });

  it("keeps only the year of an unparseable or odd date", async () => {
    const r = await plantedResult();
    expect(deidentifyScoreResult({ ...SYNTH_CALL, createdAt: "not a date" }, r, medicareRubric, { pseudonymKey: KEY }).year).toBeNull();
    expect(deidentifyScoreResult({ ...SYNTH_CALL, createdAt: "2025-01-02" }, r, medicareRubric, { pseudonymKey: KEY }).year).toBe(2025);
  });
});

describe("pseudonymize", () => {
  it("is stable for one key and different for another key or id", () => {
    const a = pseudonymize("call-1", KEY);
    expect(pseudonymize("call-1", KEY)).toBe(a);
    expect(pseudonymize("call-2", KEY)).not.toBe(a);
    expect(pseudonymize("call-1", "z".repeat(40))).not.toBe(a);
    expect(a).not.toContain("call-1");
    expect(a).toMatch(/^call_[0-9a-f]{24}$/);
  });
});

describe("assertNoIdentifierPatterns", () => {
  it("catches identifiers in nested strings and in keys", () => {
    expect(() => assertNoIdentifierPatterns({ a: [{ b: PLANTED.mbi }] })).toThrow(DeidentificationError);
    expect(() => assertNoIdentifierPatterns({ [PLANTED.phone]: 1 })).toThrow(DeidentificationError);
    expect(() => assertNoIdentifierPatterns({ a: PLANTED.dob })).toThrow(DeidentificationError);
    expect(() => assertNoIdentifierPatterns({ a: PLANTED.email })).toThrow(DeidentificationError);
  });

  it("never flags a pseudonym, whatever the id or key", () => {
    for (let i = 0; i < 3000; i++) {
      const ref = pseudonymize(randomBytes(12).toString("hex"), randomBytes(24).toString("hex"));
      expect(() => assertNoIdentifierPatterns({ callRef: ref })).not.toThrow();
    }
  });

  it("allows 1-800-MEDICARE, which the redactor deliberately keeps", () => {
    expect(() => assertNoIdentifierPatterns({ a: "1-800-MEDICARE" })).not.toThrow();
  });
});
