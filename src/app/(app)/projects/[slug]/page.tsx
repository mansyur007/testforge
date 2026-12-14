import Link from "next/link";
import { TFIcon } from "@/components/icons";
import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { requireSession } from "@/lib/auth";
import { PRIORITIES, CASE_TYPES } from "@/lib/constants";
import { memberScope } from "@/lib/projects";
import { ProjectTabs } from "@/components/ProjectTabs";
import { NewSuiteForm } from "@/components/NewSuiteForm";
import { CasesTable } from "@/components/CasesTable";
import { SuiteTree, type SuiteNode } from "@/components/SuiteTree";
import { SuiteRail, SuiteRailLayout, SuiteRailShowButton } from "@/components/SuiteRail";
import { SuiteFolderGrid } from "@/components/SuiteFolderGrid";
import { SavedViewsMenu } from "@/components/SavedViewsMenu";
import { ExportMenu } from "@/components/ExportMenu";
import { sanitizeCaseFilters, viewHref } from "@/lib/saved-views";
import { loadPerms } from "@/lib/permissions";
import { aiConfigured, orgIdForUser } from "@/lib/ai";
import { AiGenerateCases } from "@/components/AiGenerateCases";

export const dynamic = "force-dynamic";

export default async function ProjectPage({
  params,
  searchParams,
}: {
  params: { slug: string };
  searchParams: { suite?: string; priority?: string; type?: string; q?: string; tag?: string; v?: string; review?: string; applied?: string };
}) {
  const session = await requireSession();
  const project = await db.project.findFirst({
    where: { slug: params.slug, ...memberScope(session.userId) },
    include: { suites: { orderBy: { order: "asc" } } },
  });
  if (!project) notFound();

  // F-10: opening the list with no params at all applies the user's default
  // view. `?v=all` (the "All cases" pseudo-view) suppresses this on purpose.
  if (Object.values(searchParams).every((v) => !v)) {
    const def = await db.savedView.findFirst({
      where: {
        projectId: project.id,
        userId: session.userId,
        entity: "CASES",
        isDefault: true,
      },
    });
    if (def)
      redirect(
        viewHref(project.slug, def.id, sanitizeCaseFilters(JSON.parse(def.filtersJson)))
      );
  }

  const savedViews = await db.savedView.findMany({
    where: {
      projectId: project.id,
      entity: "CASES",
      OR: [{ userId: session.userId }, { shared: true }],
    },
    orderBy: { name: "asc" },
  });

  const where: Prisma.TestCaseWhereInput = {
    projectId: project.id,
    deletedAt: null,
  };
  if (searchParams.suite) where.suiteId = searchParams.suite;
  if (searchParams.priority) where.priority = searchParams.priority;
  if (searchParams.type) where.type = searchParams.type;
  if (searchParams.q) where.title = { contains: searchParams.q };
  if (searchParams.tag) where.tags = { contains: searchParams.tag };
  // F-15: "Needs my review" — cases in review assigned to the current user.
  if (searchParams.review === "mine") {
    where.status = "IN_REVIEW";
    where.reviewerId = session.userId;
  }

  const cases = await db.testCase.findMany({
    where,
    orderBy: [{ order: "asc" }, { seq: "asc" }], // F-24: manual drag-reorder, tie-broken by creation order
    include: { suite: true },
  });

  // F-24: target project picker for "Copy to project…" — the user's other
  // projects where they have write access (VIEWER can't hold the copy).
  const otherProjects = await db.projectMember.findMany({
    where: { userId: session.userId, role: { not: "VIEWER" }, project: { slug: { not: project.slug } } },
    select: { project: { select: { id: true, slug: true, name: true } } },
    orderBy: { project: { name: "asc" } },
  });

  // F-15: how many cases are waiting on this user's review (for the chip badge).
  const needsMyReview = await db.testCase.count({
    where: {
      projectId: project.id,
      deletedAt: null,
      status: "IN_REVIEW",
      reviewerId: session.userId,
    },
  });
  const reviewMine = searchParams.review === "mine";

  // F-14: permission-derived (covers custom roles).
  const perms = await loadPerms(session.userId, project.id);
  const canWrite = perms.has("case.write");
  // F-47: set by the template apply redirect. Parsed rather than trusted — it
  // is a URL param anyone can hand-edit, and it only drives a count in prose.
  const appliedCount = Number.parseInt(searchParams.applied ?? "", 10) || 0;
  // F-29: only offer AI generation when the org has a key configured.
  const orgId = await orgIdForUser(session.userId);
  const aiOn = canWrite && !!orgId && (await aiConfigured(orgId));
  const childrenOf = (id: string) =>
    project.suites.filter((s) => s.parentId === id);

  // Active-case count per suite (incl. sub-suites) so the delete button can warn
  // up front instead of letting an empty-only delete be attempted.
  const grouped = await db.testCase.groupBy({
    by: ["suiteId"],
    where: { projectId: project.id, deletedAt: null },
    _count: { _all: true },
  });
  const directCaseCount = new Map<string, number>();
  for (const g of grouped)
    if (g.suiteId) directCaseCount.set(g.suiteId, g._count._all);
  // `parentId` tidak punya constraint anti-siklus di DB dan suite bisa dibuat
  // lewat REST API / importer, jadi setiap traversal membawa set id yang sudah
  // dikunjungi — data rusak memotong cabang, bukan mematikan halaman.
  const subtreeCaseCount = (id: string, seen = new Set<string>()): number => {
    if (seen.has(id)) return 0;
    seen.add(id);
    return (
      (directCaseCount.get(id) ?? 0) +
      childrenOf(id).reduce((sum, ch) => sum + subtreeCaseCount(ch.id, seen), 0)
    );
  };

  // Nesting sedalam ini tidak masuk akal untuk suite QA; lebih dalam tetap
  // dihitung di caseCount tapi tidak dirender.
  const MAX_TREE_DEPTH = 8;
  const buildTree = (
    parentId: string | null,
    depth = 0,
    seen = new Set<string>()
  ): SuiteNode[] => {
    if (depth >= MAX_TREE_DEPTH) return [];
    return project.suites
      .filter((s) => (s.parentId ?? null) === parentId && !seen.has(s.id))
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
      .map((s) => ({
        id: s.id,
        name: s.name,
        caseCount: subtreeCaseCount(s.id),
        children: buildTree(s.id, depth + 1, new Set(seen).add(s.id)),
      }));
  };

  // Urutan DFS yang sama dengan tree, dipakai untuk dropdown parent di form.
  const flattenTree = (
    nodes: SuiteNode[],
    depth = 0
  ): { id: string; name: string; depth: number }[] =>
    nodes.flatMap((n) => [
      { id: n.id, name: n.name, depth },
      ...flattenTree(n.children, depth + 1),
    ]);

  const suiteTree = buildTree(null);

  // Grid folder ala Drive di atas tabel case: isi folder yang sedang dibuka.
  // Node aktif dicari di tree yang sudah dibangun supaya guard siklus & batas
  // kedalaman berlaku sama seperti di sidebar.
  const findNode = (nodes: SuiteNode[], id: string): SuiteNode | null => {
    for (const n of nodes) {
      if (n.id === id) return n;
      const hit = findNode(n.children, id);
      if (hit) return hit;
    }
    return null;
  };
  const openFolder = searchParams.suite
    ? findNode(suiteTree, searchParams.suite)
    : null;
  const folderHref = (suiteId?: string) => {
    const p = new URLSearchParams();
    Object.entries({ ...searchParams, suite: suiteId }).forEach(
      ([k, v]) => v && p.set(k, String(v))
    );
    const s = p.toString();
    return `/projects/${project.slug}${s ? `?${s}` : ""}`;
  };
  const folders = (openFolder ? openFolder.children : suiteTree).map((n) => ({
    id: n.id,
    name: n.name,
    href: folderHref(n.id),
    caseCount: n.caseCount,
    childCount: n.children.length,
  }));

  // Breadcrumb from the open folder back to the root, so users can navigate
  // back up — the folder grid itself only ever drills further in.
  const crumbs: { id: string; name: string }[] = [];
  for (let id: string | null = openFolder?.id ?? null; id; ) {
    const suite = project.suites.find((s) => s.id === id);
    if (!suite) break;
    crumbs.unshift({ id: suite.id, name: suite.name });
    id = suite.parentId ?? null;
    if (crumbs.length > MAX_TREE_DEPTH) break;
  }

  return (
    <div className="space-y-6">
      <ProjectTabs slug={project.slug} name={project.name} active="cases" />

      {/* F-47: confirmation after a template apply. The redirect also sets
          ?suite= to the created root, so the list below is already filtered to
          exactly what just arrived. */}
      {appliedCount > 0 && (
        <p
          data-testid="template-applied-banner"
          className="rounded-lg border border-success-border bg-success-soft px-4 py-3 text-sm text-success-soft-fg"
        >
          Added {appliedCount} test case{appliedCount === 1 ? "" : "s"} from the
          template. They are listed below — review and adapt them to your product
          before running them.
        </p>
      )}

      {/* Below md the suite rail stacks above the case list — side by side on a
          phone left the list ~60px wide. Desktop (≥md) is unchanged. */}
      <SuiteRailLayout slug={project.slug}>
        {/* Sidebar suite tree. Below md SuiteRail collapses this to a tappable
            "Test Suites" header so the cases table stays on the first screen;
            ≥md it is the same always-open w-64 column as before. */}
        <SuiteRail slug={project.slug}>
          <SuiteTree
            slug={project.slug}
            canWrite={canWrite}
            activeSuite={searchParams.suite}
            searchParams={searchParams}
            roots={suiteTree}
          />
          <div className="mt-3">
            <NewSuiteForm
              projectId={project.id}
              suites={flattenTree(suiteTree)}
            />
          </div>
        </SuiteRail>

        {/* Case list */}
        <div className="min-w-0 flex-1 space-y-4">
          {/* Toolbar. Ten controls in one flex-wrap row collapsed into a ragged
              six-line pile on a phone: the search box stranded mid-row, "Filter"
              orphaned, and neighbours on the same line off by 2-3px because
              items-center centres each one in a line of mixed heights.
              Below md it becomes two bands — filters, then actions — with every
              child stretching so each line is flush on both edges.
              Both wrappers are `display: contents` by default, so from md up
              they vanish from layout and the desktop row is the same flat list
              of children it has always been. Every mobile rule is an additive
              `max-md:` override on top of the untouched original classes: an
              `md:` counter-rule has to re-derive the desktop value and one that
              got it wrong (md:min-w-0 on the form) collapsed the search box from
              192px to 51px. */}
          <div className="flex flex-wrap items-center gap-2 max-md:flex-col max-md:flex-nowrap max-md:items-stretch">
          <div className="contents max-md:flex max-md:flex-wrap max-md:items-stretch max-md:gap-2 max-md:[&>*]:grow max-md:[&_[data-testid=saved-views-trigger]]:w-full">
            {/* Desktop only: brings the suite rail back after "hide". */}
            <SuiteRailShowButton />
            <SavedViewsMenu
              projectId={project.id}
              projectSlug={project.slug}
              canShare={canWrite}
              canManageShared={session.role === "ADMIN"}
              activeViewId={searchParams.v}
              currentFilters={sanitizeCaseFilters(searchParams)}
              views={savedViews.map((v) => ({
                id: v.id,
                name: v.name,
                shared: v.shared,
                isDefault: v.isDefault,
                mine: v.userId === session.userId,
                filters: sanitizeCaseFilters(JSON.parse(v.filtersJson)),
              }))}
            />
            {/* Full width on a phone so the search box owns its own line and
                the two selects share the next one, instead of the search being
                stranded at w-48 with a select crammed beside it. */}
            <form className="flex flex-1 flex-wrap items-center gap-2 max-md:w-full max-md:flex-none">
              {searchParams.suite && (
                <input type="hidden" name="suite" value={searchParams.suite} />
              )}
              <input
                name="q"
                defaultValue={searchParams.q}
                placeholder="Search test cases..."
                className="bg-surface text-content-strong w-48 rounded-lg border border-hairline-strong px-3 py-2 text-sm focus:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring max-md:w-full max-md:min-w-0"
              />
              <select
                name="priority"
                defaultValue={searchParams.priority ?? ""}
                className="bg-surface text-content-strong rounded-lg border border-hairline-strong px-2 py-2 text-sm max-md:min-w-0 max-md:flex-1"
              >
                <option value="">All Priorities</option>
                {PRIORITIES.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
              <select
                name="type"
                defaultValue={searchParams.type ?? ""}
                className="bg-surface text-content-strong rounded-lg border border-hairline-strong px-2 py-2 text-sm max-md:min-w-0 max-md:flex-1"
              >
                <option value="">All Types</option>
                {CASE_TYPES.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
              <button className="rounded-lg border border-hairline-strong px-3 py-2 text-sm hover:bg-surface-muted max-md:shrink-0">
                Filter
              </button>
            </form>
          </div>

          <div className="contents max-md:flex max-md:flex-wrap max-md:items-stretch max-md:gap-2 max-md:[&>*]:grow max-md:[&_[data-testid=export-menu-trigger]]:w-full">
            {/* F-15: "Needs my review" toggle chip. */}
            <Link
              href={
                reviewMine
                  ? `/projects/${project.slug}?v=all${searchParams.suite ? `&suite=${searchParams.suite}` : ""}`
                  : `/projects/${project.slug}?review=mine${searchParams.suite ? `&suite=${searchParams.suite}` : ""}`
              }
              data-testid="review-filter-chip"
              className={`rounded-lg border px-3 py-2 text-sm ${
                reviewMine
                  ? "border-warning-border bg-warning-soft text-warning-soft-fg"
                  : "border-hairline-strong hover:bg-surface-muted"
              }`}
            >
              <TFIcon name="review" className="mr-1 inline-block h-4 w-4 align-[-3px]" />
              Needs my review
              {needsMyReview > 0 && (
                <span
                  className="ml-1.5 rounded-full bg-warning px-1.5 py-0.5 text-xs font-semibold text-white"
                  data-testid="review-filter-count"
                >
                  {needsMyReview}
                </span>
              )}
            </Link>
            <ExportMenu
              items={[
                { label: "CSV", href: `/api/export/cases?project=${project.slug}`, testid: "export-csv-link" },
                { label: "XLSX", href: `/api/export/cases-xlsx?project=${project.slug}`, testid: "export-xlsx-link" },
                { label: "JSON", href: `/api/export/cases-json?project=${project.slug}`, testid: "export-json-link" },
                {
                  label: "Gherkin (.feature)",
                  href: `/api/export/gherkin?project=${project.slug}`,
                  testid: "export-gherkin-link",
                },
              ]}
            />
            {/* F-35: printable case catalog, scoped to the active suite/view. */}
            <Link
              href={`/print/projects/${project.slug}/cases${(() => {
                const p = new URLSearchParams();
                if (searchParams.suite) p.set("suite", searchParams.suite);
                if (searchParams.v && searchParams.v !== "all") p.set("view", searchParams.v);
                const qs = p.toString();
                return qs ? `?${qs}` : "";
              })()}`}
              target="_blank"
              rel="noopener"
              data-testid="print-cases-link"
              className="rounded-lg border border-hairline-strong px-3 py-2 text-sm hover:bg-surface-muted"
            >
              <span className="inline-flex items-center gap-1.5"><TFIcon name="print" className="h-4 w-4" /> Print view</span>
            </Link>
            <Link
              href={`/projects/${project.slug}/import`}
              className="rounded-lg border border-hairline-strong px-3 py-2 text-sm hover:bg-surface-muted"
            >
              <span className="inline-flex items-center gap-1.5"><TFIcon name="upload" className="h-4 w-4" /> Import</span>
            </Link>
            {canWrite && (
              <Link
                href={`/projects/${project.slug}/templates`}
                data-testid="templates-link"
                className="rounded-lg border border-hairline-strong px-3 py-2 text-sm hover:bg-surface-muted"
              >
                <span className="inline-flex items-center gap-1.5"><TFIcon name="checklist" className="h-4 w-4" /> Templates</span>
              </Link>
            )}
            {aiOn && <AiGenerateCases projectId={project.id} />}
            {canWrite && (
              <Link
                href={`/projects/${project.slug}/cases/new${searchParams.suite ? `?suite=${searchParams.suite}` : ""}`}
                data-testid="case-new"
                className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover max-md:text-center"
              >
                + Test Case
              </Link>
            )}
          </div>
          </div>

          {openFolder && (
            <div
              data-testid="suite-breadcrumb"
              className="flex flex-wrap items-center gap-2 text-sm text-content-subtle"
            >
              <Link
                href={folderHref()}
                data-testid="suite-breadcrumb-root"
                className="hover:text-content"
              >
                All suites
              </Link>
              {crumbs.map((c) => (
                <span key={c.id} className="flex items-center gap-2">
                  <span>/</span>
                  <Link
                    href={folderHref(c.id)}
                    data-testid={`suite-breadcrumb-${c.id}`}
                    className="text-content hover:text-content-strong"
                  >
                    {c.name}
                  </Link>
                </span>
              ))}
            </div>
          )}

          <SuiteFolderGrid folders={folders} open={!!openFolder} />

          <CasesTable
            projectSlug={project.slug}
            projectName={project.name}
            canWrite={canWrite}
            searchParams={searchParams}
            otherProjects={otherProjects.map((m) => m.project)}
            cases={cases.map((c) => ({
              id: c.id,
              seq: c.seq,
              title: c.title,
              suiteName: c.suite?.name ?? null,
              priority: c.priority,
              type: c.type,
              status: c.status,
              automationStatus: c.automationStatus,
              tags: c.tags,
            }))}
          />
        </div>
      </SuiteRailLayout>
    </div>
  );
}
