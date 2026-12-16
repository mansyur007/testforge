"use client";

import { useState } from "react";
import { useFormState, useFormStatus } from "react-dom";
import { createCase, updateCase } from "@/app/actions/cases";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import {
  CustomFieldInputs,
  type CustomDefItem,
  type MemberOption,
} from "@/components/CustomFieldInputs";
import {
  PRIORITIES,
  CASE_TYPES,
  CASE_FORM_STATUSES,
  AUTOMATION_STATUSES,
  isSharedRef,
  type InlineStep,
  type TestStep,
} from "@/lib/constants";
import { isGherkinCaseSteps } from "@/lib/steps";
import { extractVars, type Dataset } from "@/lib/datasets";
import { formatDuration } from "@/lib/duration";
import { GherkinBlock } from "@/components/GherkinBlock";

// F-04: shared step groups offered by the "Insert shared steps" picker.
export type SharedGroupOption = {
  id: string;
  title: string;
  stepCount: number;
  steps: InlineStep[];
};

// Every suite at any depth, parents before children (DFS), with its depth for
// indentation. A suite whose parent is missing, or that sits in a cycle, is
// still listed (as a root) — dropping it would make the select fall back to
// "(no suite)" and a save would silently move the case out of its suite.
function suiteOptions(suites: { id: string; name: string; parentId: string | null }[]) {
  const out: { id: string; name: string; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (parentId: string | null, depth: number) => {
    for (const s of suites) {
      if ((s.parentId ?? null) !== parentId || seen.has(s.id)) continue;
      seen.add(s.id);
      out.push({ id: s.id, name: s.name, depth });
      visit(s.id, depth + 1);
    }
  };
  visit(null, 0);
  // Whatever the walk from the root never reached: orphans and cycles.
  for (const s of suites)
    if (!seen.has(s.id)) {
      seen.add(s.id);
      out.push({ id: s.id, name: s.name, depth: 0 });
      visit(s.id, 1);
    }
  return out;
}

const inputCls =
  "w-full rounded-lg border border-hairline-strong px-3 py-2 text-sm focus:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring";
const labelCls = "mb-1 block text-sm font-medium text-content";

function SubmitButton({ isEdit }: { isEdit: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      data-testid="case-form-submit"
      className="rounded-lg bg-accent px-5 py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
    >
      {pending ? "Saving..." : isEdit ? "Save Changes" : "Create Test Case"}
    </button>
  );
}

export function CaseForm({
  projectId,
  projectSlug,
  suites,
  initial,
  defaultSuiteId,
  customDefs = [],
  members = [],
  sharedGroups = [],
}: {
  projectId: string;
  // Enables paste-a-screenshot in the Markdown editors (edit mode only — a
  // new case has no id to attach to yet).
  projectSlug?: string;
  suites: { id: string; name: string; parentId: string | null }[];
  defaultSuiteId?: string;
  customDefs?: CustomDefItem[];
  members?: MemberOption[];
  sharedGroups?: SharedGroupOption[];
  initial?: {
    caseId: string;
    title: string;
    description: string;
    preconditions: string;
    postconditions?: string;
    expectedResult: string;
    priority: string;
    type: string;
    status: string;
    automationStatus: string;
    tags: string;
    linkedIssues: string;
    suiteId: string;
    steps: TestStep[];
    custom?: Record<string, unknown>;
    datasets?: Dataset[];
    estimateSeconds?: number | null;
  };
}) {
  const isEdit = Boolean(initial);
  const [state, formAction] = useFormState(
    isEdit ? updateCase : createCase,
    undefined
  );
  const [steps, setSteps] = useState<TestStep[]>(
    initial?.steps?.length && !isGherkinCaseSteps(initial.steps)
      ? initial.steps
      : [{ action: "", expected: "" }]
  );
  // F-27: a Gherkin case's whole scenario is one textarea, not the dynamic
  // step-row editor — format is derived from the case's stored steps once.
  const [format, setFormat] = useState<"STEPS" | "GHERKIN">(
    isGherkinCaseSteps(initial?.steps) ? "GHERKIN" : "STEPS"
  );
  const [gherkinText, setGherkinText] = useState(
    isGherkinCaseSteps(initial?.steps) ? initial.steps[0].gherkin : ""
  );
  // F-13: parameters/datasets — {{var}} tokens in step text become columns;
  // "extraVars" lets a user add a column for a var used elsewhere (e.g. title).
  const [datasets, setDatasets] = useState<Dataset[]>(initial?.datasets ?? []);
  const [extraVars, setExtraVars] = useState<string[]>([]);
  const discoveredVars =
    format === "GHERKIN"
      ? extractVars(gherkinText, "")
      : steps
          .filter((s): s is InlineStep => !isSharedRef(s))
          .flatMap((s) => extractVars(s.action, s.expected, s.data));
  const vars = Array.from(new Set([...discoveredVars, ...extraVars]));

  const setStep = (i: number, key: keyof InlineStep, value: string) => {
    setSteps((prev) =>
      prev.map((s, idx) => (idx === i ? { ...s, [key]: value } : s))
    );
  };

  // F-04: replace a shared reference with an editable copy of its steps.
  const unlinkShared = (i: number) => {
    setSteps((prev) => {
      const ref = prev[i];
      if (!isSharedRef(ref)) return prev;
      const group = sharedGroups.find((g) => g.id === ref.shared);
      const copy = group?.steps.length ? group.steps.map((s) => ({ ...s })) : [];
      return [...prev.slice(0, i), ...copy, ...prev.slice(i + 1)];
    });
  };

  const moveStep = (i: number, dir: -1 | 1) => {
    setSteps((prev) => {
      const next = [...prev];
      const j = i + dir;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  };

  return (
    <form action={formAction} className="space-y-6">
      <input type="hidden" name="projectId" value={projectId} />
      {initial && <input type="hidden" name="caseId" value={initial.caseId} />}
      <input
        type="hidden"
        name="stepsJson"
        value={
          format === "GHERKIN"
            ? JSON.stringify([{ gherkin: gherkinText }])
            : JSON.stringify(steps.filter((s) => isSharedRef(s) || s.action.trim()))
        }
      />
      <input
        type="hidden"
        name="datasetJson"
        value={JSON.stringify(datasets.filter((d) => d.name.trim()))}
      />

      {state?.error && (
        <p className="rounded-lg bg-danger-soft px-4 py-2.5 text-sm text-danger-soft-fg">
          {state.error}
        </p>
      )}

      <div className="rounded-xl border border-hairline bg-surface p-6">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="md:col-span-2">
            <label className={labelCls}>
              Title <span className="text-danger">*</span>
            </label>
            <input
              name="title"
              required
              defaultValue={initial?.title}
              data-testid="case-title-input"
              placeholder="e.g. Valid login with a registered email"
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls}>Test Suite</label>
            <select name="suiteId" defaultValue={initial?.suiteId ?? defaultSuiteId ?? ""} className={inputCls}>
              <option value="">(no suite)</option>
              {suiteOptions(suites).map((o) => (
                <option key={o.id} value={o.id}>
                  {"— ".repeat(o.depth)}
                  {o.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>Priority</label>
            <select name="priority" defaultValue={initial?.priority ?? "MEDIUM"} className={inputCls}>
              {PRIORITIES.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>Type</label>
            <select name="type" defaultValue={initial?.type ?? "FUNCTIONAL"} className={inputCls}>
              {CASE_TYPES.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>Status</label>
            {/* F-15: IN_REVIEW/APPROVED are driven by the review panel, not this
                form. Keep the current value selectable so editing a case that is
                under review round-trips its real status. */}
            <select name="status" defaultValue={initial?.status ?? "ACTIVE"} className={inputCls}>
              {(initial?.status &&
              !CASE_FORM_STATUSES.includes(
                initial.status as (typeof CASE_FORM_STATUSES)[number]
              )
                ? [initial.status, ...CASE_FORM_STATUSES]
                : CASE_FORM_STATUSES
              ).map((s) => (
                <option key={s} value={s}>
                  {s.replace(/_/g, " ")}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>Automation Status</label>
            <select
              name="automationStatus"
              defaultValue={initial?.automationStatus ?? "NOT_AUTOMATED"}
              className={inputCls}
            >
              {AUTOMATION_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s.replace(/_/g, " ")}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>Tags (comma-separated)</label>
            <input
              name="tags"
              defaultValue={initial?.tags}
              placeholder="smoke, login, regression"
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls}>Estimate</label>
            <input
              name="estimate"
              defaultValue={formatDuration(initial?.estimateSeconds)}
              placeholder={`e.g. "90", "1m 30s", "1:30"`}
              data-testid="case-estimate-input"
              className={inputCls}
            />
          </div>
          <div className="md:col-span-2">
            <label className={labelCls}>Description (Markdown supported)</label>
            <MarkdownEditor
              name="description"
              rows={3}
              defaultValue={initial?.description}
              placeholder="Context and purpose of the test..."
              testId="case-description-editor"
              projectSlug={projectSlug}
              entityType="CASE"
              entityId={initial?.caseId}
            />
          </div>
          <div className="md:col-span-2">
            <label className={labelCls}>Preconditions (Markdown supported)</label>
            <MarkdownEditor
              name="preconditions"
              rows={2}
              defaultValue={initial?.preconditions}
              placeholder="Conditions that must be met before the test..."
              projectSlug={projectSlug}
              entityType="CASE"
              entityId={initial?.caseId}
            />
          </div>
          <div className="md:col-span-2">
            <label className={labelCls}>Postconditions (Markdown supported)</label>
            <MarkdownEditor
              name="postconditions"
              rows={2}
              defaultValue={initial?.postconditions}
              placeholder="State the system should be left in after the test..."
              testId="case-postconditions-editor"
              projectSlug={projectSlug}
              entityType="CASE"
              entityId={initial?.caseId}
            />
          </div>
          <div className="md:col-span-2">
            <label className={labelCls}>Linked Issues (URLs, comma-separated)</label>
            <input
              name="linkedIssues"
              defaultValue={initial?.linkedIssues}
              placeholder="https://jira.../PROJ-123"
              className={inputCls}
            />
          </div>
          <CustomFieldInputs
            defs={customDefs}
            values={initial?.custom}
            members={members}
          />
        </div>
      </div>

      <div className="rounded-xl border border-hairline bg-surface p-6">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="font-semibold">
            Steps to Reproduce <span className="text-danger">*</span>
          </h3>
          {/* F-27: Gherkin cases store one raw scenario body instead of rows. */}
          <div className="flex rounded-lg border border-hairline-strong p-0.5 text-xs">
            <button
              type="button"
              data-testid="case-format-steps"
              onClick={() => setFormat("STEPS")}
              className={`rounded px-2.5 py-1 font-medium ${format === "STEPS" ? "bg-accent text-white" : "text-content-muted hover:bg-surface-muted"}`}
            >
              Steps
            </button>
            <button
              type="button"
              data-testid="case-format-gherkin"
              onClick={() => setFormat("GHERKIN")}
              className={`rounded px-2.5 py-1 font-medium ${format === "GHERKIN" ? "bg-accent text-white" : "text-content-muted hover:bg-surface-muted"}`}
            >
              Gherkin (BDD)
            </button>
          </div>
        </div>
        {format === "GHERKIN" ? (
          <div className="grid gap-3 md:grid-cols-2">
            <textarea
              rows={12}
              value={gherkinText}
              onChange={(e) => setGherkinText(e.target.value)}
              placeholder={"Feature: ...\n\n  Scenario: ...\n    Given ...\n    When ...\n    Then ..."}
              data-testid="case-gherkin-input"
              className={`${inputCls} font-mono text-xs`}
            />
            <div>
              <p className="mb-1 text-xs font-medium text-content-muted">Preview</p>
              {gherkinText.trim() ? (
                <GherkinBlock text={gherkinText} />
              ) : (
                <p className="text-xs text-content-subtle">Nothing to preview yet.</p>
              )}
            </div>
          </div>
        ) : (
        <>
        <div className="space-y-3">
          {steps.map((step, i) =>
            isSharedRef(step) ? (
              // F-04: a shared-steps reference — read-only block; edit the
              // group in the library, or unlink to copy the steps inline.
              (() => {
                const group = sharedGroups.find((g) => g.id === step.shared);
                return (
                  <div key={i} className="flex items-start gap-2" data-testid="shared-ref-row">
                    <span className="mt-2 w-6 text-right text-sm font-medium text-content-subtle">
                      {i + 1}.
                    </span>
                    <div className="flex-1 rounded-lg border border-accent-ring bg-accent-soft px-3 py-2">
                      <p className="text-sm font-medium text-accent-soft-fg">
                        ⛓ {group?.title ?? "Missing shared steps"}
                        <span className="ml-2 font-normal text-accent-text">
                          {group ? `${group.stepCount} shared steps` : "group was deleted"}
                        </span>
                      </p>
                      {group && (
                        <p className="mt-0.5 truncate text-xs text-accent-text/80">
                          {group.steps.map((s) => s.action).join(" → ")}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-1 pt-1.5">
                      <button type="button" onClick={() => moveStep(i, -1)} title="Move up"
                        className="rounded border border-hairline px-1.5 py-0.5 text-xs text-content-muted hover:bg-surface-muted">↑</button>
                      <button type="button" onClick={() => moveStep(i, 1)} title="Move down"
                        className="rounded border border-hairline px-1.5 py-0.5 text-xs text-content-muted hover:bg-surface-muted">↓</button>
                      <button type="button" title="Unlink — copy the steps inline"
                        onClick={() => unlinkShared(i)}
                        className="rounded border border-accent-ring px-1.5 py-0.5 text-xs text-accent-text hover:bg-accent-soft">⛓✕</button>
                      <button type="button" title="Remove"
                        onClick={() => setSteps((p) => p.filter((_, idx) => idx !== i))}
                        className="rounded border border-danger-border px-1.5 py-0.5 text-xs text-danger hover:bg-danger-soft">✕</button>
                    </div>
                  </div>
                );
              })()
            ) : (
              <div key={i} className="flex items-start gap-2">
                <span className="mt-2 w-6 text-right text-sm font-medium text-content-subtle">
                  {i + 1}.
                </span>
                <textarea
                  rows={1}
                  value={step.action}
                  onChange={(e) => setStep(i, "action", e.target.value)}
                  placeholder="Action step, e.g. Open the /login page"
                  className={inputCls}
                />
                <textarea
                  rows={1}
                  value={step.data ?? ""}
                  onChange={(e) => setStep(i, "data", e.target.value)}
                  placeholder="Test data (optional)"
                  data-testid={`step-data-${i}`}
                  className={inputCls}
                />
                <textarea
                  rows={1}
                  value={step.expected}
                  onChange={(e) => setStep(i, "expected", e.target.value)}
                  placeholder="Expected result for this step"
                  className={inputCls}
                />
                <div className="flex shrink-0 gap-1 pt-1.5">
                  <button type="button" onClick={() => moveStep(i, -1)} title="Move up"
                    className="rounded border border-hairline px-1.5 py-0.5 text-xs text-content-muted hover:bg-surface-muted">↑</button>
                  <button type="button" onClick={() => moveStep(i, 1)} title="Move down"
                    className="rounded border border-hairline px-1.5 py-0.5 text-xs text-content-muted hover:bg-surface-muted">↓</button>
                  <button type="button" title="Delete"
                    onClick={() => setSteps((p) => p.filter((_, idx) => idx !== i))}
                    className="rounded border border-danger-border px-1.5 py-0.5 text-xs text-danger hover:bg-danger-soft">✕</button>
                </div>
              </div>
            )
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSteps((p) => [...p, { action: "", expected: "" }])}
            className="rounded-lg border border-dashed border-hairline-strong px-4 py-2 text-sm text-content-muted hover:border-accent hover:text-accent-text"
          >
            + Add Step
          </button>
          {sharedGroups.length > 0 && (
            <select
              value=""
              data-testid="insert-shared-steps"
              onChange={(e) => {
                if (e.target.value)
                  setSteps((p) => [...p, { shared: e.target.value }]);
              }}
              className="rounded-lg border border-dashed border-accent-ring px-3 py-2 text-sm text-accent-text hover:border-accent"
            >
              <option value="">⛓ Insert shared steps…</option>
              {sharedGroups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.title} ({g.stepCount})
                </option>
              ))}
            </select>
          )}
        </div>
        </>
        )}
        <div className="mt-4">
          <label className={labelCls}>Overall Expected Result (Markdown supported)</label>
          <MarkdownEditor
            name="expectedResult"
            rows={2}
            defaultValue={initial?.expectedResult}
            placeholder="The expected final result of this test case..."
            projectSlug={projectSlug}
            entityType="CASE"
            entityId={initial?.caseId}
          />
        </div>
      </div>

      {/* F-13: parameters/datasets — data-driven runs, one result per row. */}
      <div className="rounded-xl border border-hairline bg-surface p-6">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-semibold">Parameters</h3>
          <button
            type="button"
            onClick={() => setExtraVars((p) => [...p, `var${p.length + 1}`])}
            className="rounded-lg border border-dashed border-hairline-strong px-3 py-1.5 text-xs text-content-muted hover:border-accent hover:text-accent-text"
          >
            + Add variable column
          </button>
        </div>
        <p className="mb-3 text-xs text-content-subtle">
          Use <code className="rounded bg-surface-muted px-1">{"{{var}}"}</code> in
          steps; each dataset row below runs the case once with those values
          substituted. Leave empty for a single, non-parameterized case.
        </p>
        {vars.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm" data-testid="dataset-table">
              <thead>
                <tr className="text-left text-xs font-medium uppercase text-content-subtle">
                  <th className="pb-2 pr-2">Dataset name</th>
                  {vars.map((v) => (
                    <th key={v} className="pb-2 pr-2">
                      {"{{" + v + "}}"}
                    </th>
                  ))}
                  <th />
                </tr>
              </thead>
              <tbody>
                {datasets.map((d, i) => (
                  <tr key={i}>
                    <td className="pb-2 pr-2">
                      <input
                        value={d.name}
                        data-testid="dataset-name-input"
                        placeholder="e.g. Admin user"
                        onChange={(e) =>
                          setDatasets((prev) =>
                            prev.map((row, idx) =>
                              idx === i ? { ...row, name: e.target.value } : row
                            )
                          )
                        }
                        className={inputCls}
                      />
                    </td>
                    {vars.map((v) => (
                      <td key={v} className="pb-2 pr-2">
                        <input
                          value={d.values[v] ?? ""}
                          onChange={(e) =>
                            setDatasets((prev) =>
                              prev.map((row, idx) =>
                                idx === i
                                  ? {
                                      ...row,
                                      values: { ...row.values, [v]: e.target.value },
                                    }
                                  : row
                              )
                            )
                          }
                          className={inputCls}
                        />
                      </td>
                    ))}
                    <td className="pb-2">
                      <button
                        type="button"
                        onClick={() =>
                          setDatasets((prev) => prev.filter((_, idx) => idx !== i))
                        }
                        className="rounded border border-danger-border px-1.5 py-0.5 text-xs text-danger hover:bg-danger-soft"
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <button
          type="button"
          data-testid="add-dataset-row"
          onClick={() => setDatasets((p) => [...p, { name: "", values: {} }])}
          className="mt-2 rounded-lg border border-dashed border-hairline-strong px-4 py-2 text-sm text-content-muted hover:border-accent hover:text-accent-text"
        >
          + Add Dataset Row
        </button>
      </div>

      <SubmitButton isEdit={isEdit} />
    </form>
  );
}
