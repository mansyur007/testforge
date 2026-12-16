import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSession } from "@/lib/auth";
import { parseTestRailXml } from "@/lib/importers/testrail";
import { parseQaseJson } from "@/lib/importers/qase";
import { parseTestLinkXml } from "@/lib/importers/testlink";
import { parseFeatureFile } from "@/lib/importers/gherkin";
import { commitImport } from "@/lib/importers/commit";
import { matchExistingCases, type MatchTarget } from "@/lib/importers/match";
import { ImportParseError, type ParsedImport } from "@/lib/importers/types";
import { can } from "@/lib/permissions";

// F-22: TestRail XML / Qase JSON / TestLink XML importers, mirroring the CSV
// importer's dry-run-then-commit flow (see /api/import/cases). F-27 adds
// Gherkin .feature files to the same pipeline.
const PARSERS: Record<string, (body: string) => ParsedImport> = {
  testrail: parseTestRailXml,
  qase: parseQaseJson,
  testlink: parseTestLinkXml,
  gherkin: parseFeatureFile,
};

const SAMPLE_SIZE = 20;

export async function POST(
  req: NextRequest,
  { params }: { params: { tool: string } }
) {
  const session = await getSession();
  if (!session)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const parse = PARSERS[params.tool];
  if (!parse)
    return NextResponse.json(
      { error: `Unknown import tool "${params.tool}"` },
      { status: 400 }
    );

  const projectSlug = req.nextUrl.searchParams.get("project");
  const dryRun = req.nextUrl.searchParams.get("dryRun") === "true";
  // "upsert" updates cases that already exist instead of duplicating them.
  const mode = req.nextUrl.searchParams.get("mode") === "upsert" ? "upsert" : "create";
  const project = await db.project.findFirst({
    where: { slug: projectSlug ?? "", members: { some: { userId: session.userId } } },
  });
  if (!project)
    return NextResponse.json({ error: "Project not found" }, { status: 404 });

  const body = await req.text();
  let parsed: ParsedImport;
  try {
    parsed = parse(body);
  } catch (err) {
    const message = err instanceof ImportParseError ? err.message : "Could not parse the uploaded file";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  const canManageFields = await can(session.userId, project.id, "fields.manage");
  if (!dryRun && !(await can(session.userId, project.id, "case.write")))
    return NextResponse.json({ error: "You don't have permission to create or edit test cases" }, { status: 403 });

  if (dryRun) {
    // Every distinct suite path the commit would resolve: each case's path and
    // its ancestors, plus the source's own suites (empty ones included).
    const suitePaths = new Set(
      [...parsed.cases.map((c) => c.suitePath), ...(parsed.suitePaths ?? [])].flatMap((p) =>
        p.map((_, i) => p.slice(0, i + 1).join(" > "))
      )
    );
    // Tell the user up front which custom fields the commit would create, or
    // which values it would drop for lack of permission.
    const fieldNotes: string[] = [];
    const usedLabels = new Set(
      parsed.cases.flatMap((c) => Object.keys(c.custom).map((l) => l.toLowerCase().trim()))
    );
    const wanted = (parsed.autoFields ?? []).filter((f) => usedLabels.has(f.label.toLowerCase().trim()));
    if (wanted.length) {
      const defs = await db.customFieldDef.findMany({
        where: { projectId: project.id, entity: "CASE" },
        select: { key: true, label: true },
      });
      const missing = wanted.filter(
        (f) => !defs.some((d) => d.key === f.key || d.label.toLowerCase().trim() === f.label.toLowerCase().trim())
      );
      if (missing.length)
        fieldNotes.push(
          canManageFields
            ? `custom fields will be created: ${missing.map((f) => f.label).join(", ")}`
            : `you lack the "fields.manage" permission, so these values will not be imported: ${missing
                .map((f) => f.label)
                .join(", ")} (ask a project admin to import, or to create these case fields first)`
        );
    }
    const targets: MatchTarget[] =
      mode === "upsert"
        ? await matchExistingCases(project.id, parsed.cases, parsed.externalIdField)
        : parsed.cases.map(() => null);
    const actionOf = (t: MatchTarget) => (t === "ambiguous" ? "skip" : t ? "update" : "create");
    const ambiguous = parsed.cases.filter((_, i) => targets[i] === "ambiguous");
    const warnings = [
      // One line per suite + title, not per case: same-title groups repeat.
      ...Array.from(
        ambiguous.reduce((m, c) => {
          const label = `${c.suitePath.length ? c.suitePath.join(" > ") + " > " : ""}${c.title}`;
          return m.set(label, (m.get(label) ?? 0) + 1);
        }, new Map<string, number>())
      ).map(
        ([label, n]) =>
          `"${label}"${n > 1 ? ` (${n} cases in file)` : ""}: the existing cases with this suite + title can't be matched one-to-one — skipped; remove the extra copies in TestForge and import again`
      ),
      ...fieldNotes,
      ...parsed.toolWarnings,
      ...parsed.cases.flatMap((c) => c.warnings.map((w) => `"${c.title}": ${w}`)),
    ];
    return NextResponse.json({
      mode,
      totalCases: parsed.cases.length,
      totalSuites: suitePaths.size,
      toCreate: targets.filter((t) => t === null).length,
      toUpdate: targets.filter((t) => t && t !== "ambiguous").length,
      toSkip: ambiguous.length,
      sample: parsed.cases.slice(0, SAMPLE_SIZE).map((c, i) => ({
        action: actionOf(targets[i]),
        title: c.title,
        suitePath: c.suitePath.join(" / ") || "(project root)",
        priority: c.priority,
        type: c.type,
        stepCount: c.steps.length,
      })),
      warnings,
    });
  }

  const result = await commitImport(project.id, session.userId, parsed.cases, {
    autoFields: parsed.autoFields,
    suiteDescriptions: parsed.suiteDescriptions,
    suitePaths: parsed.suitePaths,
    canManageFields,
    mode,
    externalIdField: parsed.externalIdField,
  });
  return NextResponse.json(result);
}
