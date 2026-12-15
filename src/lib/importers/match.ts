import { db } from "@/lib/db";
import type { ImportedCase } from "./types";

// Re-import ("update existing") matching. Read-only, so the dry-run preview and
// the commit share it. Each imported case resolves to:
//   - an existing case id    → update it
//   - null                   → create a new case
//   - "ambiguous"            → skip (the existing cases that fit can't be told
//                              apart)
// Matching order: the source tool's own id (e.g. Qase ID custom field), then
// suite path + title (case-insensitive title), which also catches cases
// imported before the source id was stored.
// Exports often hold several cases with the same title in the same suite
// (copied cases, or sibling suites with the same name that collapse into one
// path). An earlier import created them in file order, so when a file has N
// cases sharing a suite + title and exactly N unclaimed existing cases share
// it too, they are paired in order (file order <-> case seq). Any other count
// is ambiguous.

export type MatchTarget = string | null | "ambiguous";

const norm = (s: string) => s.toLowerCase().trim();

export async function matchExistingCases(
  projectId: string,
  cases: ImportedCase[],
  externalIdField?: { key: string; label: string }
): Promise<MatchTarget[]> {
  const [existing, suites, defs] = await Promise.all([
    db.testCase.findMany({
      where: { projectId, deletedAt: null },
      select: { id: true, title: true, suiteId: true, customJson: true, seq: true },
      orderBy: { seq: "asc" },
    }),
    db.testSuite.findMany({
      where: { projectId },
      select: { id: true, parentId: true, name: true },
    }),
    externalIdField
      ? db.customFieldDef.findMany({
          where: { projectId, entity: "CASE" },
          select: { key: true, label: true },
        })
      : Promise.resolve([]),
  ]);

  // suite id -> "Root > Child" path, the same join commitImport keys suites by.
  const suiteById = new Map(suites.map((s) => [s.id, s]));
  const pathCache = new Map<string, string>();
  const pathOf = (id: string | null): string => {
    if (!id) return "";
    const cached = pathCache.get(id);
    if (cached !== undefined) return cached;
    const parts: string[] = [];
    let cursor = suiteById.get(id);
    for (let guard = 0; cursor && guard < 50; guard++) {
      parts.unshift(cursor.name);
      cursor = cursor.parentId ? suiteById.get(cursor.parentId) : undefined;
    }
    const path = parts.join(" > ");
    pathCache.set(id, path);
    return path;
  };

  // The project's field may have been created by hand with another key but the
  // same label — resolve the key actually used in customJson.
  const idKey = externalIdField
    ? defs.find((d) => d.key === externalIdField.key)?.key ??
      defs.find((d) => norm(d.label) === norm(externalIdField.label))?.key
    : undefined;

  const push = (m: Map<string, string[]>, k: string, id: string) => {
    const list = m.get(k);
    if (list) list.push(id);
    else m.set(k, [id]);
  };
  const byExternal = new Map<string, string[]>();
  const byPathTitle = new Map<string, string[]>();
  const hasExternal = new Set<string>();
  for (const c of existing) {
    if (idKey) {
      try {
        const v = (JSON.parse(c.customJson || "{}") as Record<string, unknown>)[idKey];
        if (v != null && String(v).trim()) {
          push(byExternal, String(v).trim(), c.id);
          hasExternal.add(c.id);
        }
      } catch {
        // unreadable customJson — fall back to title matching for this case
      }
    }
    push(byPathTitle, `${pathOf(c.suiteId)}\u0000${norm(c.title)}`, c.id);
  }

  const result: MatchTarget[] = cases.map(() => null);
  const claimed = new Set<string>();

  // Pass 1: the source tool's id. Unique by nature — two existing cases with
  // the same id are real duplicates.
  const pending: number[] = [];
  cases.forEach((c, i) => {
    const ext = c.externalId?.trim();
    const hits = ext && idKey ? byExternal.get(ext) : undefined;
    if (!hits?.length) return pending.push(i);
    if (hits.length > 1 || claimed.has(hits[0])) return void (result[i] = "ambiguous");
    claimed.add(hits[0]);
    result[i] = hits[0];
  });

  // Pass 2: suite path + title, paired in order inside each same-key group.
  const groups = new Map<string, number[]>();
  for (const i of pending) {
    const key = `${cases[i].suitePath.join(" > ")}\u0000${norm(cases[i].title)}`;
    const g = groups.get(key);
    if (g) g.push(i);
    else groups.set(key, [i]);
  }
  for (const [key, fileIdx] of Array.from(groups.entries())) {
    // A candidate that already carries a different source id belongs to
    // another case of the source tool — don't take it over by title.
    const candidates = (byPathTitle.get(key) ?? []).filter(
      (id) =>
        !claimed.has(id) &&
        !(hasExternal.has(id) && fileIdx.some((i) => cases[i].externalId?.trim()))
    );
    if (!candidates.length) continue; // all new → create
    if (candidates.length !== fileIdx.length) {
      for (const i of fileIdx) result[i] = "ambiguous";
      continue;
    }
    fileIdx.forEach((i, n) => {
      claimed.add(candidates[n]);
      result[i] = candidates[n];
    });
  }
  return result;
}
