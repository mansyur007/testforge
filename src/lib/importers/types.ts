// F-22: shared intermediate shape every tool parser reduces to, so the
// committer (suite-by-path creation + chunked case creation) is written once.

export { toArray } from "@/lib/result-parsers/types";

export type ImportedStep = { action: string; expected: string; data?: string };
// F-27: a Gherkin case stores its whole scenario body as one raw-text step,
// same shape TestCase.stepsJson uses ([{gherkin: "..."}]) — see lib/gherkin.ts.
export type ImportedGherkinStep = { gherkin: string };

export type ImportedCase = {
  suitePath: string[]; // e.g. ["Auth", "Login"] — [] = project root
  title: string;
  description?: string;
  preconditions?: string;
  postconditions?: string;
  expectedResult?: string;
  steps: ImportedStep[] | ImportedGherkinStep[];
  priority: string; // already mapped to a PRIORITIES value
  type: string; // already mapped to a CASE_TYPES value
  tags: string; // comma-separated
  automationStatus?: string; // an AUTOMATION_STATUSES value; omitted = schema default (NOT_AUTOMATED)
  status?: string; // a CASE_FORM_STATUSES value; omitted = schema default (ACTIVE)
  mutedReason?: string; // set = import the case already muted (F-21) with this reason
  datasets?: { name: string; values: Record<string, string> }[]; // F-13 parameter rows
  externalId?: string; // the source tool's case id, stored in ParsedImport.externalIdField — used to match on re-import
  custom: Record<string, string>; // source field label -> raw value, best-effort matched at commit time
  warnings: string[]; // per-case, e.g. "unknown priority '99' — defaulted to MEDIUM"
};

// A CASE custom field the importer wants to exist so source metadata with no
// TestForge column (e.g. Qase severity) is kept. Created at commit time only
// when no def with the same key/label exists and the user may manage fields;
// DROPDOWN options are the values actually seen in the file.
export type AutoCustomField = {
  key: string; // FIELD_KEY_RE-compliant
  label: string; // the label ImportedCase.custom uses
  type: "TEXT" | "CHECKBOX" | "DROPDOWN";
  options?: string[];
};

export type ParsedImport = {
  cases: ImportedCase[];
  toolWarnings: string[]; // parse-level, not tied to one case (e.g. "3 cases skipped: no title")
  autoFields?: AutoCustomField[];
  suiteDescriptions?: Record<string, string>; // suitePath.join(" > ") -> description, applied to suites the import creates
  suitePaths?: string[][]; // every suite in the source, in source order — so suites with no cases are created too
  externalIdField?: { key: string; label: string }; // custom field holding ImportedCase.externalId
};

export class ImportParseError extends Error {}
