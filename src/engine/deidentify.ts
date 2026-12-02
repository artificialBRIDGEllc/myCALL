/**
 * De-identification of scored-call records for any AI provider that is NOT
 * covered by the AWS BAA (the Anthropic API fallback).
 *
 * Design: ALLOW-LIST, FAIL CLOSED.
 *  - Output is built field by field from a fixed shape. Nothing is copied by
 *    "removing the bad parts"; anything not named here simply does not exist
 *    in the output.
 *  - Free text is never forwarded: not transcripts, utterances, evidence quotes,
 *    summaries, rationales, coaching lines, extracted values, titles, agent or
 *    customer names, or error text. Names and addresses cannot be detected
 *    reliably in free text, so the only safe handling is to drop it.
 *  - Strings that do pass through (rubric, criterion, component and field ids)
 *    must match the rubric the caller supplies. An unknown id throws.
 *  - The call id becomes a keyed pseudonym (HMAC-SHA256). The key stays local, so
 *    the receiver cannot reverse or link it; the owner can recompute it.
 *  - The call date is reduced to the year (HIPAA Safe Harbor allows year only).
 *  - A last check serializes the result and throws if any string still looks
 *    like an MBI, SSN, card, phone, email or date.
 *
 * This is a technical safeguard, not a compliance determination. It does not
 * replace a decision by the privacy officer that sending this data is allowed.
 */
import { createHmac } from "node:crypto";
import type { CallMetrics, ComplianceStatus, CriterionResult, Rubric, ScoreResult } from "../core/types.js";
import { redactPHI } from "./redact.js";

export class DeidentificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeidentificationError";
  }
}

export interface DeidOptions {
  /** Secret for pseudonyms, at least 32 characters. Never sent to the provider. */
  pseudonymKey: string;
}

/** The call fields the de-identifier reads. Everything else on a call is ignored. */
export interface DeidCallInput {
  id: string;
  /** ISO timestamp. Only the year is kept. */
  createdAt: string;
}

export interface DeidCriterion {
  criterionId: string;
  status: CriterionResult["status"];
  fraction: number;
  earned: number;
  maxPoints: number;
  source: CriterionResult["source"];
  late: boolean;
  componentsFound: string[];
  /** How many evidence quotes existed. The quotes themselves are dropped. */
  evidenceCount: number;
}

export interface DeidentifiedCall {
  callRef: string;
  year: number | null;
  rubricId: string;
  rubricVersion: string;
  score: number;
  passed: boolean;
  compliance: ComplianceStatus;
  criticalFailures: string[];
  needsReview: string[];
  criteria: DeidCriterion[];
  metrics: CallMetrics;
  customerSentiment: ScoreResult["customerSentiment"];
  /** Which extract fields had a value. The values are dropped. */
  extractedFields: Array<{ field: string; populated: boolean }>;
}

const STATUSES = new Set(["pass", "partial", "fail", "na", "needs_review"]);
const SOURCES = new Set(["rules", "llm", "rules+llm", "human"]);
const COMPLIANCE = new Set(["pass", "fail", "review"]);
const SENTIMENTS = new Set(["positive", "neutral", "negative", "mixed"]);
const METRIC_KEYS: Array<keyof CallMetrics> = [
  "durationSec",
  "agentTalkPct",
  "customerTalkPct",
  "silencePct",
  "agentWordsPerMinute",
  "agentQuestions",
  "longestAgentMonologueSec",
  "interruptions",
];

function fail(message: string): never {
  throw new DeidentificationError(message);
}

function oneOf<T extends string>(value: unknown, allowed: Set<string>, what: string): T {
  if (typeof value !== "string" || !allowed.has(value)) fail(`${what} is not an allowed value`);
  return value as T;
}

function finite(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    fail(`${what} is not a number in ${min}..${max}`);
  }
  return value;
}

/** Keyed pseudonym for a call id. Stable for one key, unlinkable without it. */
export function pseudonymize(id: string, key: string): string {
  if (typeof key !== "string" || key.length < 32) fail("pseudonymKey must be at least 32 characters");
  if (typeof id !== "string" || id.length === 0) fail("call id is missing");
  // The "call_" prefix keeps the value from matching the numeric identifier
  // patterns, which are anchored on word boundaries.
  return `call_${createHmac("sha256", key).update(id).digest("hex").slice(0, 24)}`;
}

function year(createdAt: string): number | null {
  const t = Date.parse(createdAt);
  if (Number.isNaN(t)) return null;
  const y = new Date(t).getUTCFullYear();
  return y >= 1900 && y <= 2200 ? y : null;
}

function knownIds(rubric: Rubric) {
  const criteria = new Map<string, Set<string>>();
  for (const c of rubric.criteria) {
    criteria.set(c.id, new Set((c.components ?? []).map((k) => k.id)));
  }
  const extract = new Set((rubric.extract ?? []).map((f) => f.id));
  return { criteria, extract };
}

function criterionId(id: unknown, known: Map<string, Set<string>>): string {
  if (typeof id !== "string" || !known.has(id)) fail("a criterion id is not in the rubric");
  return id;
}

/** Throws if any string anywhere in the value still looks like an identifier. */
export function assertNoIdentifierPatterns(value: unknown): void {
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (redactPHI(v) !== v) fail("an output string matches an identifier pattern");
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        walk(k);
        walk(x);
      }
    }
  };
  walk(value);
}

export function deidentifyScoreResult(
  call: DeidCallInput,
  result: ScoreResult,
  rubric: Rubric,
  options: DeidOptions,
): DeidentifiedCall {
  if (result.rubricId !== rubric.id || result.rubricVersion !== rubric.version) {
    fail("the result was not scored with the supplied rubric version");
  }
  const known = knownIds(rubric);

  const criteria: DeidCriterion[] = result.criteria.map((c) => {
    const id = criterionId(c.criterionId, known.criteria);
    const components = known.criteria.get(id) as Set<string>;
    const found = (c.componentsFound ?? []).map((k) => {
      if (!components.has(k)) fail("a component id is not in the rubric");
      return k;
    });
    return {
      criterionId: id,
      status: oneOf(c.status, STATUSES, "criterion status"),
      fraction: finite(c.fraction, "criterion fraction", 0, 1),
      earned: finite(c.earned, "criterion points earned", 0, 1e6),
      maxPoints: finite(c.maxPoints, "criterion max points", 0, 1e6),
      source: oneOf(c.source, SOURCES, "criterion source"),
      late: c.late === true,
      componentsFound: found,
      evidenceCount: Array.isArray(c.evidence) ? c.evidence.length : 0,
    };
  });

  const metrics = {} as CallMetrics;
  for (const key of METRIC_KEYS) {
    metrics[key] = finite(result.metrics?.[key], `metric ${key}`, 0, 1e9);
  }

  const out: DeidentifiedCall = {
    callRef: pseudonymize(call.id, options.pseudonymKey),
    year: year(call.createdAt),
    rubricId: rubric.id,
    rubricVersion: rubric.version,
    score: finite(result.score, "score", 0, 100),
    passed: result.passed === true,
    compliance: oneOf(result.compliance, COMPLIANCE, "compliance"),
    criticalFailures: result.criticalFailures.map((id) => criterionId(id, known.criteria)),
    needsReview: result.needsReview.map((id) => criterionId(id, known.criteria)),
    criteria,
    metrics,
    customerSentiment:
      result.customerSentiment === null ? null : oneOf(result.customerSentiment, SENTIMENTS, "customer sentiment"),
    extractedFields: result.extracted.map((e) => {
      if (typeof e.field !== "string" || !known.extract.has(e.field)) fail("an extract field id is not in the rubric");
      return { field: e.field, populated: e.value !== null && e.value !== "" };
    }),
  };

  // rubric.id and rubric.version are caller-supplied strings too, so they are
  // covered by the same final scan as everything else.
  assertNoIdentifierPatterns(out);
  return out;
}
