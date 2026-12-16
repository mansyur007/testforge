import fs from "node:fs";
import path from "node:path";
import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { E2E } from "./global-setup";

// Qase → TestForge parity check, driven entirely through the UI.
//
// Imports a real Qase JSON export into a fresh project through the Import page,
// then walks the suite folders and opens every case (edit form + detail page)
// and compares what the UI shows against the raw export, field by field. It
// then re-imports the same file with "Update cases that already exist" and
// checks again: every case must be matched (0 new, 0 skipped, 0 changed) and
// the project must still hold exactly the same cases with the same data.
//
// The expected values are derived from the raw JSON here, NOT through
// src/lib/importers/qase.ts — reusing the parser would only prove the parser
// agrees with itself. The mapping rules below are written from Qase's export
// format so a parser bug shows up as a mismatch.
//
// Opt-in and local only: real exports carry customer data, so the file is never
// committed. Point the spec at one and run it on its own:
//
//   QASE_PARITY_JSON="$HOME/Downloads/TNLM-2026-12-14 (1).json" \
//     npx playwright test e2e/qase-parity.spec.ts
//
// Optional: QASE_PARITY_CONCURRENCY (tabs checking cases in parallel, default 4).
//
// Every difference is collected (the run does not stop at the first one) and
// written to e2e-results/qase-parity/report.md + report.json. The test fails
// if the report has any mismatch. The imported project is kept so the cases
// can be inspected; its slug is in the report.

const TC = (process.env.TF_PROJECT ?? "e2e").toUpperCase();
const SOURCE = process.env.QASE_PARITY_JSON;
const CONCURRENCY = Math.max(1, Number(process.env.QASE_PARITY_CONCURRENCY) || 4);
const REPORT_DIR = path.join(process.cwd(), "e2e-results", "qase-parity");

// ---------------------------------------------------------------------------
// Expected model, straight from the export
// ---------------------------------------------------------------------------

type Step = { action: string; data: string; expected: string };
type Expected = {
  key: string; // Qase id, or path+title+n when the export has no id
  qaseId: string;
  path: string[];
  title: string;
  description: string;
  preconditions: string;
  postconditions: string;
  priority: string;
  type: string;
  status: string;
  automationStatus: string;
  tags: string[];
  steps: Step[] | null; // null → Gherkin, see `gherkin`
  gherkin: string;
  muted: boolean;
  datasets: Record<string, string>[];
  custom: Record<string, string | boolean>;
  customFieldsInFile: boolean;
};

// Qase writes unset enums as "undefined" / "null".
function txt(raw: unknown): string {
  if (raw == null || typeof raw === "object") return "";
  const s = String(raw).replace(/\r\n?/g, "\n").trim();
  return s === "undefined" || s === "null" ? "" : s;
}
const yes = (raw: unknown) => raw === true || ["yes", "true", "1"].includes(txt(raw).toLowerCase());

const PRIORITY: Record<string, string> = { low: "LOW", medium: "MEDIUM", high: "HIGH", critical: "CRITICAL" };
// Qase severity only decides priority when priority itself is unset.
const SEVERITY_PRIORITY: Record<string, string> = {
  trivial: "LOW",
  minor: "LOW",
  normal: "MEDIUM",
  major: "HIGH",
  critical: "CRITICAL",
  blocker: "CRITICAL",
};
const TYPE: Record<string, string> = {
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
const STATUS: Record<string, string> = { actual: "ACTIVE", draft: "DRAFT", deprecated: "DEPRECATED" };
const AUTOMATION: Record<string, string> = {
  automated: "AUTOMATED",
  "to-be-automated": "IN_PROGRESS",
  "is-not-automated": "NOT_AUTOMATED",
};

type QStep = { action?: unknown; expected_result?: unknown; data?: unknown; position?: unknown; steps?: QStep[] };
type QCase = Record<string, unknown> & { steps?: QStep[] };
type QSuite = { title?: unknown; suites?: QSuite[]; cases?: QCase[] };

// Steps in Qase's own order (`position` when present), sub-steps after their parent.
function flatSteps(steps: QStep[] | undefined): Step[] {
  if (!Array.isArray(steps)) return [];
  const ordered = steps
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (Number(a.s.position) || a.i) - (Number(b.s.position) || b.i) || a.i - b.i)
    .map(({ s }) => s);
  return ordered.flatMap((s) => [
    { action: txt(s.action), data: txt(s.data), expected: txt(s.expected_result) },
    ...flatSteps(s.steps),
  ]);
}

function datasetsOf(params: unknown): Record<string, string>[] {
  const vars: [string, string[]][] = [];
  const add = (name: unknown, values: unknown) => {
    const vs = (Array.isArray(values) ? values : [values]).map(txt).filter(Boolean);
    if (txt(name) && vs.length) vars.push([txt(name), vs]);
  };
  if (Array.isArray(params))
    for (const p of params as Record<string, unknown>[]) add(p?.title ?? p?.name, p?.values ?? p?.value);
  else if (params && typeof params === "object") for (const [k, v] of Object.entries(params)) add(k, v);
  if (!vars.length) return [];
  let rows: Record<string, string>[] = [{}];
  for (const [name, values] of vars) rows = rows.flatMap((r) => values.map((v) => ({ ...r, [name]: v })));
  return rows.slice(0, 100);
}

function expectedFromExport(doc: { suites?: QSuite[]; cases?: QCase[] }): Expected[] {
  const out: Expected[] = [];
  const seen = new Map<string, number>();
  const visit = (c: QCase, suitePath: string[]) => {
    const title = txt(c.title);
    if (!title) return;
    const qaseId = txt(c.id);
    const pathKey = `${suitePath.join(" / ")}\0${title}`;
    const n = (seen.get(pathKey) ?? 0) + 1;
    seen.set(pathKey, n);

    const priority =
      PRIORITY[txt(c.priority).toLowerCase()] ?? SEVERITY_PRIORITY[txt(c.severity).toLowerCase()] ?? "MEDIUM";
    const custom: Record<string, string | boolean> = {
      severity: txt(c.severity),
      behavior: ["not-set", "not set"].includes(txt(c.behavior).toLowerCase()) ? "" : txt(c.behavior),
      layer: txt(c.layer).toLowerCase() === "unknown" ? "" : txt(c.layer),
      flaky: yes(c.is_flaky),
      milestone:
        c.milestone && typeof c.milestone === "object"
          ? txt((c.milestone as { title?: unknown }).title)
          : txt(c.milestone),
      qase_id: qaseId,
    };
    const gherkinCase = txt(c.steps_type).toLowerCase() === "gherkin";
    const cf = c.custom_fields;
    out.push({
      key: qaseId || `${pathKey}\0${n}`,
      qaseId,
      path: suitePath,
      title,
      description: txt(c.description),
      preconditions: txt(c.preconditions),
      postconditions: txt(c.postconditions),
      priority,
      type: TYPE[txt(c.type).toLowerCase()] ?? "FUNCTIONAL",
      status: STATUS[txt(c.status).toLowerCase()] ?? "ACTIVE",
      automationStatus: AUTOMATION[txt(c.automation).toLowerCase()] ?? "NOT_AUTOMATED",
      tags: Array.isArray(c.tags)
        ? (c.tags as unknown[]).map((t) => (t && typeof t === "object" ? txt((t as { title?: unknown }).title) : txt(t))).filter(Boolean)
        : [],
      steps: gherkinCase ? null : flatSteps(c.steps),
      gherkin: gherkinCase ? flatSteps(c.steps).map((s) => s.action).filter(Boolean).join("\n") : "",
      muted: yes(c.is_muted),
      datasets: datasetsOf(c.params),
      custom,
      customFieldsInFile: Array.isArray(cf) ? cf.length > 0 : !!cf && typeof cf === "object" && Object.keys(cf).length > 0,
    });
  };
  const walk = (suites: QSuite[] | undefined, parent: string[]) => {
    for (const s of suites ?? []) {
      const p = [...parent, txt(s.title) || "Untitled suite"];
      for (const c of s.cases ?? []) visit(c, p);
      walk(s.suites, p);
    }
  };
  for (const c of doc.cases ?? []) visit(c, []);
  walk(doc.suites, []);
  return out;
}

// ---------------------------------------------------------------------------
// What the UI shows
// ---------------------------------------------------------------------------

type Actual = {
  id: string;
  path: string[];
  title: string;
  description: string;
  preconditions: string;
  postconditions: string;
  priority: string;
  type: string;
  status: string;
  automationStatus: string;
  tags: string[];
  steps: Step[] | null;
  gherkin: string;
  datasets: Record<string, string>[];
  custom: Record<string, string | boolean>;
  muted: boolean;
};

async function login(page: Page) {
  await page.goto("/login");
  await page.fill('input[name="email"]', E2E.email);
  await page.fill('input[name="password"]', E2E.password);
  await page.click('button[type="submit"]');
  await page.waitForURL("**/dashboard");
}

// Case ids listed in the cases table, across every page of it.
async function caseIdsInTable(page: Page, slug: string): Promise<string[]> {
  await page.selectOption('[data-testid="cases-page-size"]', "100").catch(() => {});
  const ids: string[] = [];
  for (let guard = 0; guard < 1000; guard++) {
    ids.push(
      ...(await page.$$eval(
        '[data-testid^="case-row-"] a[href*="/cases/"]',
        (links, prefix) =>
          links
            .map((a) => a.getAttribute("href") ?? "")
            .filter((h) => h.startsWith(prefix) && !h.slice(prefix.length).includes("/"))
            .map((h) => h.slice(prefix.length)),
        `/projects/${slug}/cases/`
      ))
    );
    const next = page.locator('[data-testid="cases-next-page"]');
    if (!(await next.count()) || (await next.isDisabled())) break;
    await next.click();
  }
  return Array.from(new Set(ids));
}

// Walks the suite folder grid from the root: every folder's breadcrumb is its
// full path, and the table under it lists the cases directly in that suite.
async function crawlSuites(page: Page, slug: string) {
  const suites: { id: string; path: string[]; caseIds: string[] }[] = [];
  const queue: string[] = [];
  const folderIds = async () =>
    page.$$eval('a[data-testid^="suite-folder-card-"]', (cards) =>
      cards.map((c) => c.getAttribute("data-testid")!.replace("suite-folder-card-", ""))
    );

  await page.goto(`/projects/${slug}?v=all`);
  queue.push(...(await folderIds()));
  const allIds = await caseIdsInTable(page, slug);

  const visited = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    await page.goto(`/projects/${slug}?suite=${id}`);
    const crumbs = await page.$$eval(
      '[data-testid="suite-breadcrumb"] a[data-testid^="suite-breadcrumb-"]:not([data-testid="suite-breadcrumb-root"])',
      (links) => links.map((a) => (a.textContent ?? "").trim())
    );
    queue.push(...(await folderIds()));
    suites.push({ id, path: crumbs, caseIds: await caseIdsInTable(page, slug) });
  }
  return { suites, allIds };
}

async function readCase(page: Page, slug: string, id: string, casePath: string[]): Promise<Actual> {
  await page.goto(`/projects/${slug}/cases/${id}/edit`);
  await page.waitForSelector('[data-testid="case-title-input"]');
  const form = await page.evaluate(() => {
    const val = (sel: string) =>
      ((document.querySelector(sel) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null)?.value ?? "");
    const steps = Array.from(document.querySelectorAll('[data-testid^="step-data-"]')).map((dataBox) => {
      const boxes = Array.from(dataBox.parentElement!.querySelectorAll("textarea")) as HTMLTextAreaElement[];
      return { action: boxes[0]?.value ?? "", data: boxes[1]?.value ?? "", expected: boxes[2]?.value ?? "" };
    });
    const gherkinBox = document.querySelector('[data-testid="case-gherkin-input"]') as HTMLTextAreaElement | null;
    const custom: Record<string, string | boolean> = {};
    for (const el of Array.from(document.querySelectorAll('[name^="custom_"]')) as HTMLInputElement[]) {
      const key = el.name.slice("custom_".length);
      if (el.type === "checkbox" && el.hasAttribute("value")) {
        // multi-select: one checkbox per option
        if (el.checked) custom[key] = [custom[key], el.value].filter(Boolean).join("; ");
        else custom[key] ??= "";
      } else if (el.type === "checkbox") custom[key] = el.checked;
      else custom[key] = el.value;
    }
    return {
      title: val('input[name="title"]'),
      description: val('textarea[name="description"]'),
      preconditions: val('textarea[name="preconditions"]'),
      postconditions: val('textarea[name="postconditions"]'),
      priority: val('select[name="priority"]'),
      type: val('select[name="type"]'),
      status: val('select[name="status"]'),
      automationStatus: val('select[name="automationStatus"]'),
      tags: val('input[name="tags"]'),
      datasetJson: val('input[name="datasetJson"]'),
      gherkin: gherkinBox ? gherkinBox.value : null,
      steps,
      custom,
    };
  });

  await page.goto(`/projects/${slug}/cases/${id}`);
  await page.waitForSelector('[data-testid="case-tab-details"]');
  const muted = (await page.locator('[data-testid="case-muted-banner"]').count()) > 0;

  const norm = (s: string) => s.replace(/\r\n?/g, "\n").trim();
  const datasets = (JSON.parse(form.datasetJson || "[]") as { values?: Record<string, string> }[]).map(
    (d) => d.values ?? {}
  );
  return {
    id,
    path: casePath,
    title: norm(form.title),
    description: norm(form.description),
    preconditions: norm(form.preconditions),
    postconditions: norm(form.postconditions),
    priority: form.priority,
    type: form.type,
    status: form.status,
    automationStatus: form.automationStatus,
    tags: form.tags.split(",").map((t) => t.trim()).filter(Boolean),
    // An empty case still renders one blank step row.
    steps:
      form.gherkin != null && form.gherkin !== ""
        ? null
        : form.steps
            .map((s) => ({ action: norm(s.action), data: norm(s.data), expected: norm(s.expected) }))
            .filter((s) => s.action || s.data || s.expected),
    gherkin: norm(form.gherkin ?? ""),
    datasets,
    custom: Object.fromEntries(
      Object.entries(form.custom).map(([k, v]) => [k, typeof v === "string" ? norm(v) : v])
    ),
    muted,
  };
}

// ---------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------

type Mismatch = { phase?: string; qaseId: string; path: string; title: string; field: string; expected: unknown; actual: unknown; caseUrl?: string };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (xs: string[]) => [...xs].sort();

function compare(e: Expected, a: Actual, caseUrl: string): Mismatch[] {
  const out: Mismatch[] = [];
  const diff = (field: string, expected: unknown, actual: unknown) => {
    if (!same(expected, actual))
      out.push({ qaseId: e.qaseId, path: e.path.join(" / "), title: e.title, field, expected, actual, caseUrl });
  };
  diff("suite path", e.path, a.path);
  diff("title", e.title, a.title);
  diff("description", e.description, a.description);
  diff("preconditions", e.preconditions, a.preconditions);
  diff("postconditions", e.postconditions, a.postconditions);
  diff("priority", e.priority, a.priority);
  diff("type", e.type, a.type);
  diff("status", e.status, a.status);
  diff("automation", e.automationStatus, a.automationStatus);
  diff("tags", sorted(Array.from(new Set(e.tags))), sorted(a.tags));
  if (e.steps) {
    diff("step count", e.steps.length, a.steps?.length ?? "gherkin");
    e.steps.forEach((s, i) => {
      const got = a.steps?.[i];
      diff(`step ${i + 1} action`, s.action, got?.action);
      diff(`step ${i + 1} data`, s.data, got?.data);
      diff(`step ${i + 1} expected`, s.expected, got?.expected);
    });
  } else {
    diff("gherkin", e.gherkin, a.gherkin);
  }
  diff("muted", e.muted, a.muted);
  diff("datasets", e.datasets, a.datasets);
  for (const [key, value] of Object.entries(e.custom)) {
    const got = a.custom[key];
    // A field with no value in the file may legitimately not exist in the project.
    if (value === "" || value === false) {
      if (got !== undefined && got !== "" && got !== false) diff(`custom: ${key}`, value, got);
    } else diff(`custom: ${key}`, value, got);
  }
  return out;
}

type Phase = {
  name: string;
  importMessage: string;
  previewSummary: string;
  previewWarnings: string[];
  uiCases: number;
  uiSuites: number;
  mismatches: number;
};

function writeReport(report: {
  source: string;
  project: string;
  durationSec: number;
  fileCases: number;
  fileSuites: number;
  phases: Phase[];
  notes: string[];
  mismatches: Mismatch[];
}) {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORT_DIR, "report.json"), JSON.stringify(report, null, 2));
  const byField = new Map<string, number>();
  for (const m of report.mismatches) {
    const f = `${m.phase ?? ""} | ${m.field.replace(/^step \d+ /, "step ")}`;
    byField.set(f, (byField.get(f) ?? 0) + 1);
  }
  const show = (v: unknown) => "`" + JSON.stringify(v).slice(0, 300).replace(/`/g, "'").replace(/\|/g, "\\|") + "`";
  const cell = (v: string) => v.replace(/\|/g, "\\|");
  const md = [
    `# Qase → TestForge parity report`,
    ``,
    `- Source: ${path.basename(report.source)}`,
    `- Project: \`${report.project}\``,
    `- File: ${report.fileCases} cases, ${report.fileSuites} suites`,
    `- Duration: ${report.durationSec}s`,
    `- **Mismatches: ${report.mismatches.length}**`,
    ``,
    `## Phases`,
    ``,
    `| Phase | Preview | Import result | UI cases | UI suites | Mismatches |`,
    `|---|---|---|---|---|---|`,
    ...report.phases.map(
      (p) =>
        `| ${p.name} | ${cell(p.previewSummary)} | ${cell(p.importMessage)} | ${p.uiCases} | ${p.uiSuites} | ${p.mismatches} |`
    ),
    ``,
    ...(report.notes.length ? [`## Notes`, ``, ...report.notes.map((n) => `- ${n}`), ``] : []),
    ...report.phases.flatMap((p) =>
      p.previewWarnings.length
        ? [`## Preview warnings (${p.name})`, ``, ...p.previewWarnings.map((w) => `- ${w}`), ``]
        : []
    ),
    ...(byField.size
      ? [`## Mismatches by field`, ``, `| Phase | Field | Count |`, `|---|---|---|`, ...Array.from(byField).map(([f, n]) => `| ${f} | ${n} |`), ``]
      : []),
    ...(report.mismatches.length
      ? [
          `## Details`,
          ``,
          `| Phase | Qase ID | Suite | Title | Field | Expected | Actual |`,
          `|---|---|---|---|---|---|---|`,
          ...report.mismatches.map(
            (m) =>
              `| ${m.phase ?? ""} | ${m.qaseId || "—"} | ${cell(m.path)} | ${m.caseUrl ? `[${cell(m.title)}](${m.caseUrl})` : cell(m.title)} | ${m.field} | ${show(m.expected)} | ${show(m.actual)} |`
          ),
        ]
      : []),
  ].join("\n");
  fs.writeFileSync(path.join(REPORT_DIR, "report.md"), md + "\n");
}

// Upload the export on the Import page, preview, commit. Returns the preview's
// summary line + warnings and the commit message.
async function importThroughUi(page: Page, slug: string, source: string, upsert: boolean) {
  await page.goto(`/projects/${slug}/import?tab=qase`);
  await page.setInputFiles('[data-testid="import-file-qase"]', source);
  if (upsert) await page.check('[data-testid="import-upsert-qase"]');
  await page.click('[data-testid="import-preview-qase"]');
  const preview = page.locator('[data-testid="import-preview-result-qase"]');
  await expect(preview).toBeVisible({ timeout: 5 * 60_000 });
  const previewSummary = (
    await (upsert ? page.locator('[data-testid="import-upsert-summary-qase"]') : preview.locator("p").first()).innerText()
  ).trim();
  const previewWarnings = (await preview.locator("li").allInnerTexts()).map((s) => s.trim()).filter(Boolean);
  await page.click('[data-testid="import-commit-qase"]');
  const message = page.locator('[data-testid="import-message-qase"]');
  await expect(message).toBeVisible({ timeout: 15 * 60_000 });
  const importMessage = (await message.innerText()).trim();
  expect(importMessage, "the import itself failed").toContain("imported");
  return { previewSummary, previewWarnings, importMessage };
}

// ---------------------------------------------------------------------------

test(`TC-${TC}-32e Qase export and TestForge UI hold the same data, also after an update re-import`, async ({ page, context, baseURL }, testInfo) => {
  test.skip(!SOURCE, "set QASE_PARITY_JSON to a Qase JSON export to run the parity check");
  test.setTimeout(4 * 60 * 60_000);
  const started = Date.now();
  const source = path.resolve(SOURCE!.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
  const doc = JSON.parse(fs.readFileSync(source, "utf8"));
  const expected = expectedFromExport(doc);
  const notes: string[] = [];
  if (expected.some((e) => e.customFieldsInFile))
    notes.push("The export has Qase custom_fields values; those are not compared (only the built-in properties are).");

  const fileSuitePaths = new Set<string>();
  const walkSuites = (x: QSuite, parent: string[]) => {
    const p = [...parent, txt(x.title) || "Untitled suite"];
    fileSuitePaths.add(p.join(" / "));
    for (const c of x.suites ?? []) walkSuites(c, p);
  };
  for (const s of doc.suites ?? []) walkSuites(s, []);
  const fileCount = new Map<string, number>();
  for (const e of expected) fileCount.set(e.path.join(" / "), (fileCount.get(e.path.join(" / ")) ?? 0) + 1);

  const mismatches: Mismatch[] = [];
  const phases: Phase[] = [];

  // Walks every folder and opens every case, comparing it with the export.
  // Returns the case ids the UI shows, so phases can be compared with each other.
  async function verify(phase: string, slug: string): Promise<{ ids: string[]; suites: number }> {
    const push = (m: Mismatch) => mismatches.push({ phase, ...m });
    const caseUrl = (id: string) => `${baseURL}/projects/${slug}/cases/${id}`;

    // Suites: same paths, same number of direct cases in each.
    const { suites, allIds } = await crawlSuites(page, slug);
    const pathOf = new Map<string, string[]>();
    for (const s of suites) for (const id of s.caseIds) pathOf.set(id, s.path);
    const uiIds = Array.from(new Set([...allIds, ...Array.from(pathOf.keys())]));
    const uiCount = new Map<string, number>();
    for (const s of suites) uiCount.set(s.path.join(" / "), (uiCount.get(s.path.join(" / ")) ?? 0) + s.caseIds.length);
    const uiSuitePaths = new Set(suites.map((s) => s.path.join(" / ")));
    const suiteRow = (p: string, field: string, exp: unknown, act: unknown) =>
      push({ qaseId: "", path: p, title: "(suite)", field, expected: exp, actual: act });
    for (const p of Array.from(fileSuitePaths)) {
      if (!uiSuitePaths.has(p)) suiteRow(p, "suite exists", true, false);
      else if ((fileCount.get(p) ?? 0) !== (uiCount.get(p) ?? 0))
        suiteRow(p, "cases in suite", fileCount.get(p) ?? 0, uiCount.get(p) ?? 0);
    }
    for (const p of Array.from(uiSuitePaths)) if (!fileSuitePaths.has(p)) suiteRow(p, "suite exists", false, true);
    if (uiIds.length !== expected.length)
      push({ qaseId: "", path: "", title: "(project)", field: "case count", expected: expected.length, actual: uiIds.length });

    // Every case, in parallel tabs sharing the logged-in session.
    const actual: Actual[] = [];
    const queue = [...uiIds];
    const worker = async (ctx: BrowserContext) => {
      const tab = await ctx.newPage();
      try {
        for (let id = queue.shift(); id; id = queue.shift()) {
          try {
            actual.push(await readCase(tab, slug, id, pathOf.get(id) ?? []));
          } catch (err) {
            push({ qaseId: "", path: (pathOf.get(id) ?? []).join(" / "), title: id, field: "case page", expected: "readable", actual: String(err).slice(0, 200), caseUrl: caseUrl(id) });
          }
          const done = uiIds.length - queue.length;
          if (done % 100 === 0) console.log(`[qase-parity] ${phase}: ${done}/${uiIds.length} cases read`);
        }
      } finally {
        await tab.close();
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(context)));

    // Pair file cases with UI cases (Qase ID, else suite + title in order) and compare.
    const uiByKey = new Map<string, Actual>();
    const seen = new Map<string, number>();
    const ordered = [...actual].sort((x, y) => uiIds.indexOf(x.id) - uiIds.indexOf(y.id));
    for (const a of ordered) {
      const qid = typeof a.custom.qase_id === "string" ? a.custom.qase_id : "";
      if (qid) {
        if (uiByKey.has(qid))
          push({ qaseId: qid, path: a.path.join(" / "), title: a.title, field: "duplicate in TestForge", expected: 1, actual: 2, caseUrl: caseUrl(a.id) });
        uiByKey.set(qid, a);
        continue;
      }
      const k = `${a.path.join(" / ")}\0${a.title}`;
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      uiByKey.set(`${k}\0${n}`, a);
    }
    const matched = new Set<string>();
    for (const e of expected) {
      const a = uiByKey.get(e.key);
      if (!a) {
        push({ qaseId: e.qaseId, path: e.path.join(" / "), title: e.title, field: "case exists", expected: true, actual: false });
        continue;
      }
      matched.add(a.id);
      for (const m of compare(e, a, caseUrl(a.id))) push(m);
    }
    for (const a of actual)
      if (!matched.has(a.id))
        push({ qaseId: String(a.custom.qase_id ?? ""), path: a.path.join(" / "), title: a.title, field: "case exists", expected: false, actual: true, caseUrl: caseUrl(a.id) });
    return { ids: uiIds, suites: uiSuitePaths.size };
  }

  const record = async (name: string, slug: string, imp: Awaited<ReturnType<typeof importThroughUi>>) => {
    const before = mismatches.length;
    const result = await verify(name, slug);
    phases.push({ name, ...imp, uiCases: result.ids.length, uiSuites: result.suites, mismatches: mismatches.length - before });
    return result;
  };

  // 1. Fresh project, created through the UI.
  await login(page);
  const slug = `qase-parity-${Date.now().toString(36)}`;
  await page.goto("/projects");
  await page.fill('[data-testid="project-name-input"]', `Qase parity ${path.basename(source)}`.slice(0, 80));
  await page.fill('input[name="slug"]', slug);
  await page.click('[data-testid="project-create-submit"]');
  await page.waitForURL(`**/projects/${slug}**`);

  // 2. First import (create mode), then check everything.
  const first = await record("import", slug, await importThroughUi(page, slug, source, false));

  // 3. Re-import the same file with "Update cases that already exist". Every
  // case must be matched (0 new, 0 skipped), nothing may change because the
  // data is identical (0 updated, 0 suites created), and afterwards the
  // project must still hold exactly the same cases with the same data.
  const re = await importThroughUi(page, slug, source, true);
  const total = expected.length;
  const want = (field: string, exp: number, text: string, re_: RegExp) => {
    const got = Number(re_.exec(text)?.[1] ?? NaN);
    if (got !== exp) mismatches.push({ phase: "re-import", qaseId: "", path: "", title: "(import)", field, expected: exp, actual: Number.isNaN(got) ? text : got });
  };
  want("preview: new", 0, re.previewSummary, /(\d+)\s*new/);
  want("preview: to update", total, re.previewSummary, /(\d+)\s*to update/);
  want("preview: skipped", 0, re.previewSummary, /(\d+)\s*skipped/);
  want("result: cases created", 0, re.importMessage, /(\d+) test cases imported/);
  want("result: suites created", 0, re.importMessage, /\((\d+) suites created\)/);
  want("result: updated", 0, re.importMessage, /(\d+) updated/);
  want("result: unchanged", total, re.importMessage, /(\d+) unchanged/);
  if (/skipped/.test(re.importMessage)) want("result: skipped", 0, re.importMessage, /(\d+) skipped/);
  const second = await record("re-import", slug, re);
  const firstIds = new Set(first.ids);
  const gone = first.ids.filter((id) => !second.ids.includes(id));
  const added = second.ids.filter((id) => !firstIds.has(id));
  if (gone.length || added.length)
    mismatches.push({ phase: "re-import", qaseId: "", path: "", title: "(project)", field: "same case ids as after the first import", expected: { removed: 0, added: 0 }, actual: { removed: gone.length, added: added.length } });

  writeReport({
    source,
    project: slug,
    durationSec: Math.round((Date.now() - started) / 1000),
    fileCases: expected.length,
    fileSuites: fileSuitePaths.size,
    phases,
    notes,
    mismatches,
  });
  await testInfo.attach("qase-parity-report.md", { path: path.join(REPORT_DIR, "report.md"), contentType: "text/markdown" });
  console.log(`[qase-parity] ${expected.length} file cases, ${mismatches.length} mismatches → ${path.join(REPORT_DIR, "report.md")}`);

  expect(mismatches, `parity mismatches — see ${path.join(REPORT_DIR, "report.md")}`).toEqual([]);
});
