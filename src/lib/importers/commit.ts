import type { CustomFieldDef, Prisma, TestCase } from "@prisma/client";
import { db } from "@/lib/db";
import { logAudit } from "@/lib/audit";
import { recordRevision } from "@/lib/case-revisions";
import { matchExistingCases } from "./match";
import type { AutoCustomField, ImportedCase } from "./types";

// F-22: shared committer for every tool importer — creates suites by path
// (de-duped, sequential so siblings never race) then cases in chunks of 500
// (one transaction per chunk, one caseCounter reservation per chunk).
const CHUNK_SIZE = 500;

export type CommitOptions = {
  autoFields?: AutoCustomField[];
  suiteDescriptions?: Record<string, string>;
  // Every suite in the source, in source order. Created up front so a suite
  // with no cases (a placeholder in the source tool) still exists, and so
  // sibling order follows the source rather than the first case that uses it.
  suitePaths?: string[][];
  // Auto-creating custom field defs is a fields.manage action; without it the
  // importer only fills defs that already exist.
  canManageFields?: boolean;
  // "upsert": update a case that already exists (see match.ts) instead of
  // creating a duplicate. Default "create" keeps the original behavior.
  mode?: "create" | "upsert";
  externalIdField?: { key: string; label: string };
};

export type CommitResult = {
  imported: number; // new cases created
  updated: number; // existing cases changed (upsert)
  unchanged: number; // existing cases matched but already identical (upsert)
  skipped: string[]; // titles not imported: several existing cases matched (upsert)
  suitesCreated: number;
  fieldsCreated: string[]; // labels of custom field defs this import created
  fieldsSkipped: string[]; // auto fields not created (no permission) — their values were dropped
};

const norm = (s: string) => s.toLowerCase().trim();

/** Coerce an imported raw string to the shape customJson stores for the def's
 * type. Best-effort, no validation: a value that doesn't fit is kept as text
 * (an import should never fail on a custom field). */
function coerceCustom(def: CustomFieldDef, raw: string): unknown {
  switch (def.type) {
    case "CHECKBOX":
      return ["true", "yes", "1", "on"].includes(norm(raw));
    case "NUMBER": {
      const n = Number(raw.trim());
      return Number.isFinite(n) ? n : raw;
    }
    case "MULTISELECT":
      return raw
        .split(/[;,]/)
        .map((v) => v.trim())
        .filter(Boolean);
    default:
      return raw;
  }
}

export async function commitImport(
  projectId: string,
  userId: string,
  cases: ImportedCase[],
  options: CommitOptions = {}
): Promise<CommitResult> {
  const result: CommitResult = {
    imported: 0,
    updated: 0,
    unchanged: 0,
    skipped: [],
    suitesCreated: 0,
    fieldsCreated: [],
    fieldsSkipped: [],
  };
  if (!cases.length) return result;

  // 0. Upsert: decide create / update / skip BEFORE any suite is created, so
  // matching only ever sees the project as it was.
  const targets =
    options.mode === "upsert"
      ? await matchExistingCases(projectId, cases, options.externalIdField)
      : cases.map(() => null);
  const toCreate: ImportedCase[] = [];
  const toUpdate: { c: ImportedCase; id: string }[] = [];
  cases.forEach((c, i) => {
    const t = targets[i];
    if (t === "ambiguous") result.skipped.push(c.title);
    else if (t) toUpdate.push({ c, id: t });
    else toCreate.push(c);
  });

  // 1. Resolve/create every suite path first — sequential lookups so two
  // cases sharing a path never create duplicate sibling suites. A suite the
  // import creates gets the source tool's suite description, if any; an
  // existing suite is never overwritten.
  const suiteCache = new Map<string, string | null>([["", null]]);
  async function resolveSuitePath(path: string[]): Promise<string | null> {
    const key = path.join(" > ");
    const cached = suiteCache.get(key);
    if (cached !== undefined) return cached;
    const parentId = await resolveSuitePath(path.slice(0, -1));
    const name = path[path.length - 1];
    let suite = await db.testSuite.findFirst({
      where: { projectId, parentId, name },
      select: { id: true },
    });
    if (!suite) {
      const last = await db.testSuite.findFirst({
        where: { projectId, parentId },
        orderBy: { order: "desc" },
        select: { order: true },
      });
      suite = await db.testSuite.create({
        data: {
          projectId,
          parentId,
          name,
          description: options.suiteDescriptions?.[key] || null,
          order: (last?.order ?? -1) + 1,
        },
        select: { id: true },
      });
      result.suitesCreated++;
    }
    suiteCache.set(key, suite.id);
    return suite.id;
  }
  for (const p of options.suitePaths ?? []) if (p.length) await resolveSuitePath(p);
  // Updated cases keep their current suite; only new cases need a path.
  for (const c of toCreate) await resolveSuitePath(c.suitePath);

  // 2. Custom fields. First make sure the importer's auto fields exist (only
  // those some case actually has a value for), then map every source label
  // onto this project's active CASE defs by label or key (case-insensitive).
  let defs = await db.customFieldDef.findMany({ where: { projectId, entity: "CASE" } });
  const usedLabels = new Set(cases.flatMap((c) => Object.keys(c.custom).map(norm)));
  for (const f of options.autoFields ?? []) {
    if (!usedLabels.has(norm(f.label))) continue;
    const existing = defs.find((d) => d.key === f.key || norm(d.label) === norm(f.label));
    if (existing) {
      // Grow an existing dropdown with values it doesn't offer yet, so the
      // imported values stay selectable in the case form.
      if (existing.type === "DROPDOWN" && options.canManageFields && f.options?.length) {
        const current: string[] = JSON.parse(existing.optionsJson || "[]");
        const missing = f.options.filter((o) => !current.includes(o));
        if (missing.length)
          await db.customFieldDef.update({
            where: { id: existing.id },
            data: { optionsJson: JSON.stringify([...current, ...missing]) },
          });
      }
      continue;
    }
    if (!options.canManageFields) {
      result.fieldsSkipped.push(f.label);
      continue;
    }
    if (f.type === "DROPDOWN" && !f.options?.length) continue;
    const last = defs.reduce((m, d) => Math.max(m, d.order), -1);
    const def = await db.customFieldDef.create({
      data: {
        projectId,
        entity: "CASE",
        key: f.key,
        label: f.label,
        type: f.type,
        optionsJson: JSON.stringify(f.type === "DROPDOWN" ? f.options : []),
        order: last + 1,
      },
    });
    defs = [...defs, def];
    result.fieldsCreated.push(f.label);
    await logAudit({
      userId,
      action: "field.create",
      entityType: "field",
      entityId: def.id,
      detail: `CASE:${f.key} (import)`,
    });
  }

  const active = defs.filter((d) => d.active);
  const defByName = new Map<string, CustomFieldDef>();
  for (const d of active) defByName.set(norm(d.key), d);
  for (const d of active) defByName.set(norm(d.label), d); // label wins over key
  function buildCustom(custom: Record<string, string>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [label, value] of Object.entries(custom)) {
      const def = defByName.get(norm(label));
      if (def && value !== "") out[def.key] = coerceCustom(def, value);
    }
    return out;
  }
  const buildCustomJson = (custom: Record<string, string>) => JSON.stringify(buildCustom(custom));

  // 3. Chunked case creation.
  const now = new Date();
  for (let i = 0; i < toCreate.length; i += CHUNK_SIZE) {
    const chunk = toCreate.slice(i, i + CHUNK_SIZE);
    const project = await db.project.update({
      where: { id: projectId },
      data: { caseCounter: { increment: chunk.length } },
      select: { caseCounter: true },
    });
    const startSeq = project.caseCounter - chunk.length + 1;

    const created = await db.$transaction(
      chunk.map((c, idx) =>
        db.testCase.create({
          data: {
            projectId,
            suiteId: suiteCache.get(c.suitePath.join(" > ")) ?? null,
            seq: startSeq + idx,
            title: c.title,
            description: c.description || null,
            preconditions: c.preconditions || null,
            postconditions: c.postconditions || null,
            stepsJson: JSON.stringify(c.steps),
            expectedResult: c.expectedResult || null,
            priority: c.priority,
            type: c.type,
            tags: c.tags,
            ...(c.status ? { status: c.status } : {}),
            ...(c.automationStatus ? { automationStatus: c.automationStatus } : {}),
            ...(c.mutedReason
              ? { mutedAt: now, mutedReason: c.mutedReason, mutedById: userId }
              : {}),
            ...(c.datasets?.length ? { datasetJson: JSON.stringify(c.datasets) } : {}),
            customJson: buildCustomJson(c.custom),
          },
          select: { id: true },
        })
      )
    );
    for (const c of created) await recordRevision(c.id, userId); // F-05: rev 1 "created"
    result.imported += chunk.length;
  }

  // 4. Upsert updates — one case at a time so each gets its own revision.
  for (const { c, id } of toUpdate) {
    const existing = await db.testCase.findUnique({ where: { id } });
    if (!existing) continue;
    const data = buildUpdate(existing, c, buildCustom(c.custom), userId, now);
    if (!Object.keys(data).length) {
      result.unchanged++;
      continue;
    }
    await db.testCase.update({ where: { id }, data });
    await recordRevision(id, userId); // summary lists the changed fields
    result.updated++;
  }

  await logAudit({
    userId,
    action: "case.import_tool",
    entityType: "project",
    entityId: projectId,
    detail: `${result.imported} cases, ${result.suitesCreated} suites created${
      options.mode === "upsert"
        ? `, ${result.updated} updated, ${result.unchanged} unchanged, ${result.skipped.length} skipped`
        : ""
    }${
      result.fieldsCreated.length ? `, fields created: ${result.fieldsCreated.join(", ")}` : ""
    }`,
  });

  return result;
}

const splitTags = (tags: string) =>
  tags
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

/**
 * The fields of `existing` an upsert changes. Non-destructive: an empty value
 * in the file never erases TestForge content, tags and custom values merge,
 * the suite is kept, a review outcome (IN_REVIEW / APPROVED) is not reset by a
 * plain "active" source status, and an import never unmutes a case. Returns
 * only fields whose value actually differs, so an identical re-import writes
 * nothing.
 */
function buildUpdate(
  existing: TestCase,
  c: ImportedCase,
  custom: Record<string, unknown>,
  userId: string,
  now: Date
): Prisma.TestCaseUncheckedUpdateInput {
  const data: Prisma.TestCaseUncheckedUpdateInput = {};
  const set = <K extends keyof TestCase>(key: K, value: TestCase[K] | undefined) => {
    if (value === undefined || value === "" || value === null) return;
    if (value !== existing[key]) (data as Record<string, unknown>)[key] = value;
  };

  set("title", c.title);
  set("description", c.description);
  set("preconditions", c.preconditions);
  set("postconditions", c.postconditions);
  set("expectedResult", c.expectedResult);
  if (c.steps.length) set("stepsJson", JSON.stringify(c.steps));
  set("priority", c.priority);
  set("type", c.type);
  set("automationStatus", c.automationStatus);
  if (c.status && !(c.status === "ACTIVE" && ["IN_REVIEW", "APPROVED"].includes(existing.status)))
    set("status", c.status);
  if (c.datasets?.length) set("datasetJson", JSON.stringify(c.datasets));

  const tags = Array.from(new Set([...splitTags(existing.tags), ...splitTags(c.tags)])).join(",");
  set("tags", tags);

  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(existing.customJson || "{}");
  } catch {
    current = {};
  }
  if (Object.entries(custom).some(([k, v]) => JSON.stringify(current[k]) !== JSON.stringify(v)))
    data.customJson = JSON.stringify({ ...current, ...custom });

  if (c.mutedReason && !existing.mutedAt) {
    data.mutedAt = now;
    data.mutedReason = c.mutedReason;
    data.mutedById = userId;
  }
  return data;
}
