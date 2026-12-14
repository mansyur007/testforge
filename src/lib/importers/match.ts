import { db } from "@/lib/db";
import type { ImportedCase } from "./types";

// Re-import ("update existing") matching. Read-only, so the dry-run preview and
// the commit share it. Each imported case resolves to:
//   - an existing case id    → update it
//   - null                   → create a new case
//   - "ambiguous"            → skip (several existing cases fit, or another
//                              case in the same file already claimed the match)
// Matching order: the source tool's own id (e.g. Qase ID custom field), then
// suite path + title (case-insensitive title), which also catches cases
// imported before the source id was stored.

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
      select: { id: true, title: true, suiteId: true, customJson: true },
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
  for (const c of existing) {
    if (idKey) {
      try {
        const v = (JSON.parse(c.customJson || "{}") as Record<string, unknown>)[idKey];
        if (v != null && String(v).trim()) push(byExternal, String(v).trim(), c.id);
      } catch {
        // unreadable customJson — fall back to title matching for this case
      }
    }
    push(byPathTitle, `${pathOf(c.suiteId)}\u0000${norm(c.title)}`, c.id);
  }

  const claimed = new Set<string>();
  return cases.map((c) => {
    const ext = c.externalId?.trim();
    let candidates = ext && idKey ? byExternal.get(ext) : undefined;
    if (!candidates?.length)
      candidates = byPathTitle.get(`${c.suitePath.join(" > ")}\u0000${norm(c.title)}`);
    if (!candidates?.length) return null;
    if (candidates.length > 1) return "ambiguous";
    const id = candidates[0];
    if (claimed.has(id)) return "ambiguous";
    claimed.add(id);
    return id;
  });
}
