import { PRIORITIES } from "@/lib/constants";
import {
  ImportParseError,
  type AutoCustomField,
  type ImportedCase,
  type ImportedStep,
  type ParsedImport,
} from "./types";

// F-22: Qase JSON export.
//
// Two shapes are accepted. The flat one (Qase's public API returns cases and
// suites as separate paginated resources; this is what a user assembling an
// export by hand produces):
//
// {
//   "suites": [{ "id": 1, "title": "Auth", "parent_id": null }],
//   "cases": [{ "id": 10, "title": "Valid login", "suite_id": 1, ... }]
// }
//
// and Qase's own UI export ("Export → JSON"), which is nested: every suite
// carries its own `suites` and `cases` arrays and there is no `parent_id` /
// `suite_id`. Nested suites are flattened into the flat shape before parsing.
//
// Every case property Qase exports is kept:
//   title, description, preconditions, postconditions, steps (action,
//   expected_result, data, nested sub-steps), priority, type, status,
//   automation, is_muted, params, tags        → TestCase columns
//   steps_type "gherkin"                      → a Gherkin case (F-27)
//   custom_fields                             → matched project custom fields
//   severity, behavior, layer, is_flaky,
//   milestone, id                             → auto-created custom fields
//   suite description / preconditions         → TestSuite.description

const PRIORITY_MAP: Record<string, string> = {
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  critical: "CRITICAL",
};
// Severity is a fallback signal only — used when `priority` is absent.
const SEVERITY_TO_PRIORITY: Record<string, string> = {
  trivial: "LOW",
  minor: "LOW",
  normal: "MEDIUM",
  major: "HIGH",
  critical: "CRITICAL",
  blocker: "CRITICAL",
};
const TYPE_MAP: Record<string, string> = {
  functional: "FUNCTIONAL",
  smoke: "SMOKE",
  regression: "REGRESSION",
  security: "SECURITY",
  performance: "PERFORMANCE",
  e2e: "E2E",
  acceptance: "ACCEPTANCE",
  integration: "INTEGRATION",
  usability: "USABILITY",
  compatibility: "COMPATIBILITY",
  exploratory: "EXPLORATORY",
  other: "OTHER",
};
// Qase automation: "is-not-automated" | "to-be-automated" | "automated" in the
// JSON export (0 | 1 | 2 in the API). "To be automated" is planned work, which
// TestForge's IN_PROGRESS is the closest match for.
const AUTOMATION_MAP: Record<string, string> = {
  automated: "AUTOMATED",
  "2": "AUTOMATED",
  "to-be-automated": "IN_PROGRESS",
  to_be_automated: "IN_PROGRESS",
  "1": "IN_PROGRESS",
  "is-not-automated": "NOT_AUTOMATED",
  "not-automated": "NOT_AUTOMATED",
  manual: "NOT_AUTOMATED",
  "0": "NOT_AUTOMATED",
};
// Qase case status: actual | draft | deprecated (0 | 1 | 2 in the API).
const STATUS_MAP: Record<string, string> = {
  actual: "ACTIVE",
  "0": "ACTIVE",
  draft: "DRAFT",
  "1": "DRAFT",
  deprecated: "DEPRECATED",
  "2": "DEPRECATED",
};

// Custom fields auto-created for Qase metadata TestForge has no column for.
// Labels double as the keys in ImportedCase.custom.
const F_SEVERITY: AutoCustomField = { key: "severity", label: "Severity", type: "DROPDOWN" };
const F_BEHAVIOR: AutoCustomField = { key: "behavior", label: "Behavior", type: "DROPDOWN" };
const F_LAYER: AutoCustomField = { key: "layer", label: "Layer", type: "DROPDOWN" };
const F_FLAKY: AutoCustomField = { key: "flaky", label: "Flaky", type: "CHECKBOX" };
const F_MILESTONE: AutoCustomField = { key: "milestone", label: "Milestone", type: "TEXT" };
const F_QASE_ID: AutoCustomField = { key: "qase_id", label: "Qase ID", type: "TEXT" };

const MAX_DATASET_ROWS = 100;

type QaseSuite = {
  id: number | string;
  title: string;
  parent_id: number | string | null;
  description?: unknown;
  preconditions?: unknown;
};
type QaseStep = { action?: unknown; expected_result?: unknown; data?: unknown; steps?: QaseStep[] };
type QaseCase = {
  id?: unknown;
  title?: unknown;
  description?: unknown;
  preconditions?: unknown;
  postconditions?: unknown;
  suite_id?: number | string | null;
  priority?: unknown;
  severity?: unknown;
  type?: unknown;
  behavior?: unknown;
  layer?: unknown;
  status?: unknown;
  automation?: unknown;
  is_flaky?: unknown;
  is_muted?: unknown;
  milestone?: unknown;
  custom_fields?: unknown;
  params?: unknown;
  steps_type?: unknown;
  tags?: unknown;
  steps?: QaseStep[];
};
type QaseDoc = { suites?: QaseSuite[]; cases?: QaseCase[] };
type QaseNestedSuite = {
  id?: number | string;
  title?: unknown;
  description?: unknown;
  preconditions?: unknown;
  suites?: QaseNestedSuite[];
  cases?: QaseCase[];
};

// Qase writes unset enum fields as the literal string "undefined" (and
// sometimes "null"), so treat those like an absent value.
function clean(raw: unknown): string {
  if (raw == null || typeof raw === "object") return "";
  const s = String(raw).trim();
  return s === "undefined" || s === "null" ? "" : s;
}

const isYes = (raw: unknown) => raw === true || ["yes", "true", "1"].includes(clean(raw).toLowerCase());

// Nested export → flat { suites (with parent_id), cases (with suite_id) }.
// Synthetic ids keep suites distinct even if the export omits or repeats ids.
function flattenNested(doc: { suites?: QaseNestedSuite[]; cases?: QaseCase[] }): QaseDoc {
  const suites: QaseSuite[] = [];
  const cases: QaseCase[] = [...(doc.cases ?? [])];
  let seq = 0;
  const walk = (list: QaseNestedSuite[] | undefined, parentId: string | null, depth: number) => {
    if (!Array.isArray(list) || depth > 50) return;
    for (const s of list) {
      const id = `n${seq++}`;
      suites.push({
        id,
        title: clean(s.title) || "Untitled suite",
        parent_id: parentId,
        description: s.description,
        preconditions: s.preconditions,
      });
      for (const c of s.cases ?? []) cases.push({ ...c, suite_id: id });
      walk(s.suites, id, depth + 1);
    }
  };
  walk(doc.suites, null, 0);
  return { suites, cases };
}

function isNested(doc: { suites?: unknown[] }): boolean {
  return (
    Array.isArray(doc.suites) &&
    doc.suites.some(
      (s) => !!s && typeof s === "object" && ("cases" in s || "suites" in s) && !("parent_id" in s)
    )
  );
}

// Classic steps: `data` becomes the step's test data and nested sub-steps are
// flattened in order after their parent.
function mapSteps(steps: QaseStep[] | undefined, depth = 0): ImportedStep[] {
  if (!Array.isArray(steps) || depth > 10) return [];
  const out: ImportedStep[] = [];
  for (const s of steps) {
    const data = clean(s.data);
    out.push({
      action: clean(s.action),
      expected: clean(s.expected_result),
      ...(data ? { data } : {}),
    });
    out.push(...mapSteps(s.steps, depth + 1));
  }
  return out;
}

// Gherkin cases keep the scenario text in the step actions.
function gherkinText(steps: QaseStep[] | undefined): string {
  return mapSteps(steps)
    .map((s) => s.action)
    .filter(Boolean)
    .join("\n");
}

function buildSuitePath(
  suiteId: number | string | null | undefined,
  byId: Map<string, QaseSuite>
): string[] {
  const path: string[] = [];
  let cursor = suiteId != null ? byId.get(String(suiteId)) : undefined;
  let guard = 0;
  while (cursor && guard++ < 50) {
    path.unshift(cursor.title);
    cursor = cursor.parent_id != null ? byId.get(String(cursor.parent_id)) : undefined;
  }
  return path;
}

function mapPriority(c: QaseCase, warnings: string[]): string {
  const p = clean(c.priority).toLowerCase();
  if (p) {
    const mapped = PRIORITY_MAP[p];
    if (mapped) return mapped;
    if ((PRIORITIES as readonly string[]).includes(p.toUpperCase())) return p.toUpperCase();
    warnings.push(`unknown priority "${c.priority}" — defaulted to MEDIUM`);
    return "MEDIUM";
  }
  const s = clean(c.severity).toLowerCase();
  if (s && SEVERITY_TO_PRIORITY[s]) return SEVERITY_TO_PRIORITY[s];
  return "MEDIUM";
}

function mapEnum(
  raw: unknown,
  map: Record<string, string>,
  fallback: string,
  what: string,
  warnings: string[]
): string {
  const s = clean(raw).toLowerCase();
  if (!s) return fallback;
  const mapped = map[s];
  if (mapped) return mapped;
  warnings.push(`unknown ${what} "${raw}" — defaulted to ${fallback}`);
  return fallback;
}

function mapTags(raw: unknown): string {
  if (!Array.isArray(raw)) return "";
  return raw
    .map((t) => (t && typeof t === "object" ? clean((t as { title?: unknown }).title) : clean(t)))
    .filter(Boolean)
    .join(",");
}

function mapMilestone(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const m = raw as { title?: unknown; id?: unknown };
    return clean(m.title) || (clean(m.id) ? `#${clean(m.id)}` : "");
  }
  return clean(raw);
}

// custom_fields: [{title|name|label, value}] or [{id, value}] or {label: value}.
function mapCustomFields(raw: unknown, warnings: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (label: string, value: unknown) => {
    const v = Array.isArray(value) ? value.map(clean).filter(Boolean).join("; ") : clean(value);
    if (label && v) out[label] = v;
  };
  if (Array.isArray(raw)) {
    for (const f of raw) {
      if (!f || typeof f !== "object") continue;
      const o = f as { title?: unknown; name?: unknown; label?: unknown; id?: unknown; value?: unknown };
      const label = clean(o.title) || clean(o.name) || clean(o.label);
      if (label) put(label, o.value);
      else if (clean(o.value))
        warnings.push(`custom field #${clean(o.id) || "?"} has no title in the export — not imported`);
    }
  } else if (raw && typeof raw === "object") {
    for (const [label, value] of Object.entries(raw)) put(label, value);
  }
  return out;
}

// params: {name: [values]} | {name: value} | [{title|name, values|value}].
// Qase runs every combination, so rows are the cartesian product.
function mapParams(raw: unknown, warnings: string[]): ImportedCase["datasets"] {
  const vars: [string, string[]][] = [];
  const add = (name: unknown, values: unknown) => {
    const n = clean(name);
    const vs = (Array.isArray(values) ? values : [values]).map(clean).filter(Boolean);
    if (n && vs.length) vars.push([n, vs]);
  };
  if (Array.isArray(raw)) {
    for (const p of raw) {
      if (!p || typeof p !== "object") continue;
      const o = p as { title?: unknown; name?: unknown; values?: unknown; value?: unknown };
      add(o.title ?? o.name, o.values ?? o.value);
    }
  } else if (raw && typeof raw === "object") {
    for (const [name, values] of Object.entries(raw)) add(name, values);
  }
  if (!vars.length) return undefined;

  let rows: Record<string, string>[] = [{}];
  for (const [name, values] of vars) {
    rows = rows.flatMap((r) => values.map((v) => ({ ...r, [name]: v })));
    if (rows.length > MAX_DATASET_ROWS) {
      warnings.push(`params expand to more than ${MAX_DATASET_ROWS} combinations — only the first ${MAX_DATASET_ROWS} were kept`);
      rows = rows.slice(0, MAX_DATASET_ROWS);
      break;
    }
  }
  return rows.map((values) => ({ name: Object.values(values).join(" / "), values }));
}

export function parseQaseJson(json: string): ParsedImport {
  let doc: QaseDoc;
  try {
    doc = JSON.parse(json) as QaseDoc;
  } catch {
    throw new ImportParseError("Invalid JSON");
  }
  if (!doc || typeof doc !== "object")
    throw new ImportParseError('Expected a top-level "cases" or "suites" array');
  if (isNested(doc)) doc = flattenNested(doc as { suites?: QaseNestedSuite[]; cases?: QaseCase[] });
  if (!Array.isArray(doc.cases))
    throw new ImportParseError('Expected a top-level "cases" or "suites" array');

  const suiteById = new Map((doc.suites ?? []).map((s) => [String(s.id), s]));
  const cases: ImportedCase[] = [];
  const options: Record<string, Set<string>> = { severity: new Set(), behavior: new Set(), layer: new Set() };

  for (const c of doc.cases) {
    const title = String(c.title ?? "").trim();
    if (!title) continue;

    const warnings: string[] = [];
    const custom = mapCustomFields(c.custom_fields, warnings);
    const meta: [AutoCustomField, string][] = [
      [F_SEVERITY, clean(c.severity)],
      [F_BEHAVIOR, ["not-set", "not set"].includes(clean(c.behavior).toLowerCase()) ? "" : clean(c.behavior)],
      [F_LAYER, clean(c.layer).toLowerCase() === "unknown" ? "" : clean(c.layer)],
      [F_FLAKY, isYes(c.is_flaky) ? "true" : ""],
      [F_MILESTONE, mapMilestone(c.milestone)],
      [F_QASE_ID, clean(c.id)],
    ];
    for (const [f, v] of meta) {
      if (!v) continue;
      custom[f.label] = v;
      options[f.key]?.add(v);
    }

    const isGherkin = clean(c.steps_type).toLowerCase() === "gherkin";
    const gherkin = isGherkin ? gherkinText(c.steps) : "";
    if (isGherkin && !gherkin) warnings.push("Gherkin case has no scenario text — imported without steps");

    cases.push({
      suitePath: buildSuitePath(c.suite_id, suiteById),
      title,
      description: clean(c.description) || undefined,
      preconditions: clean(c.preconditions) || undefined,
      postconditions: clean(c.postconditions) || undefined,
      steps: isGherkin ? (gherkin ? [{ gherkin }] : []) : mapSteps(c.steps),
      priority: mapPriority(c, warnings),
      type: mapEnum(c.type, TYPE_MAP, "FUNCTIONAL", "type", warnings),
      status: mapEnum(c.status, STATUS_MAP, "ACTIVE", "status", warnings),
      automationStatus: mapEnum(c.automation, AUTOMATION_MAP, "NOT_AUTOMATED", "automation", warnings),
      ...(isYes(c.is_muted) ? { mutedReason: "Muted in Qase" } : {}),
      datasets: mapParams(c.params, warnings),
      externalId: clean(c.id) || undefined,
      tags: mapTags(c.tags),
      custom,
      warnings,
    });
  }

  if (!cases.length)
    throw new ImportParseError('No cases with a "title" found in the "cases" array');

  // Suite description + preconditions (TestSuite has no preconditions column).
  const suiteDescriptions: Record<string, string> = {};
  for (const s of Array.from(suiteById.values())) {
    const description = clean(s.description);
    const pre = clean(s.preconditions);
    const text = [description, pre ? `**Preconditions:**\n${pre}` : ""].filter(Boolean).join("\n\n");
    if (text) suiteDescriptions[buildSuitePath(s.id, suiteById).join(" > ")] = text;
  }

  const autoFields: AutoCustomField[] = [
    { ...F_SEVERITY, options: Array.from(options.severity) },
    { ...F_BEHAVIOR, options: Array.from(options.behavior) },
    { ...F_LAYER, options: Array.from(options.layer) },
    F_FLAKY,
    F_MILESTONE,
    F_QASE_ID,
  ];

  return {
    cases,
    toolWarnings: [],
    autoFields,
    suiteDescriptions,
    suitePaths: Array.from(suiteById.values()).map((s) => buildSuitePath(s.id, suiteById)),
    externalIdField: { key: F_QASE_ID.key, label: F_QASE_ID.label },
  };
}
