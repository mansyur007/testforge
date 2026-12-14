import type { CustomFieldDef } from "@prisma/client";
import { db } from "@/lib/db";
import { logAudit } from "@/lib/audit";
import { recordRevision } from "@/lib/case-revisions";
import type { AutoCustomField, ImportedCase } from "./types";

// F-22: shared committer for every tool importer — creates suites by path
// (de-duped, sequential so siblings never race) then cases in chunks of 500
// (one transaction per chunk, one caseCounter reservation per chunk).
const CHUNK_SIZE = 500;

export type CommitOptions = {
  autoFields?: AutoCustomField[];
  suiteDescriptions?: Record<string, string>;
  // Auto-creating custom field defs is a fields.manage action; without it the
  // importer only fills defs that already exist.
  canManageFields?: boolean;
};

export type CommitResult = {
  imported: number;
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
  const result: CommitResult = { imported: 0, suitesCreated: 0, fieldsCreated: [], fieldsSkipped: [] };
  if (!cases.length) return result;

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
  for (const c of cases) await resolveSuitePath(c.suitePath);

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
  function buildCustomJson(custom: Record<string, string>): string {
    const out: Record<string, unknown> = {};
    for (const [label, value] of Object.entries(custom)) {
      const def = defByName.get(norm(label));
      if (def && value !== "") out[def.key] = coerceCustom(def, value);
    }
    return JSON.stringify(out);
  }

  // 3. Chunked case creation.
  const now = new Date();
  for (let i = 0; i < cases.length; i += CHUNK_SIZE) {
    const chunk = cases.slice(i, i + CHUNK_SIZE);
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

  await logAudit({
    userId,
    action: "case.import_tool",
    entityType: "project",
    entityId: projectId,
    detail: `${result.imported} cases, ${result.suitesCreated} suites created${
      result.fieldsCreated.length ? `, fields created: ${result.fieldsCreated.join(", ")}` : ""
    }`,
  });

  return result;
}
