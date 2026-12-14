"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { Tooltip } from "@/components/Tooltip";

/**
 * Desktop (≥md) "hide suites": the rail can be put away so the case list gets
 * the full width. The rail and the "Show suites" button live in different
 * subtrees of a server page, so the state sits in a context provided by
 * {@link SuiteRailLayout}, the flex row that holds both columns.
 *
 * Persisted per project in localStorage, unlike the <md disclosure below: this
 * is a layout preference, not a step in a navigation.
 * Below md it has no effect — `md:hidden` only applies from md up and the
 * phone disclosure keeps working whatever the desktop preference is.
 */
type RailCtx = { hidden: boolean; setHidden: (v: boolean) => void };
const SuiteRailContext = createContext<RailCtx>({
  hidden: false,
  setHidden: () => {},
});

export function SuiteRailLayout({
  slug,
  children,
}: {
  slug: string;
  children: ReactNode;
}) {
  const storageKey = `tf:suites:rail-hidden:${slug}`;
  const [hidden, setHiddenState] = useState(false);

  // localStorage is client-only: SSR renders the rail, then this corrects it.
  useEffect(() => {
    try {
      setHiddenState(localStorage.getItem(storageKey) === "1");
    } catch {
      // storage unavailable — keep the rail visible
    }
  }, [storageKey]);

  const setHidden = (v: boolean) => {
    setHiddenState(v);
    try {
      if (v) localStorage.setItem(storageKey, "1");
      else localStorage.removeItem(storageKey);
    } catch {
      // ignore
    }
  };

  return (
    <SuiteRailContext.Provider value={{ hidden, setHidden }}>
      <div className="flex flex-col gap-6 md:flex-row">{children}</div>
    </SuiteRailContext.Provider>
  );
}

/**
 * Sidebar glyph shared by the hide and show buttons: a panel with a list in its
 * left column and an arrow in the right one. The arrow points left ("put the
 * sidebar away") on hide and right ("bring it back") on show.
 */
function PanelIcon({
  direction = "left",
  className = "h-4 w-4",
}: {
  direction?: "left" | "right";
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect x="3" y="3" width="18" height="18" rx="3.5" />
      <path d="M10.5 3v18" />
      <path d="M6 7h2M6 9.5h2M6 12h2" />
      {direction === "left" ? (
        <path d="M21 12h-6.5M17 9.5 14.5 12l2.5 2.5" />
      ) : (
        <path d="M14 12h4.5M16 9.5l2.5 2.5-2.5 2.5" />
      )}
    </svg>
  );
}

/** Toolbar button that brings a hidden rail back. Renders nothing otherwise. */
export function SuiteRailShowButton() {
  const { hidden, setHidden } = useContext(SuiteRailContext);
  if (!hidden) return null;
  return (
    <button
      type="button"
      onClick={() => setHidden(false)}
      data-testid="suite-rail-show"
      aria-label="Show test suites"
      className="hidden items-center gap-1.5 rounded-lg border border-hairline-strong bg-surface px-3 py-2 text-sm text-content hover:border-accent-ring hover:text-accent-soft-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring md:inline-flex"
    >
      <PanelIcon direction="right" />
      Suites
    </button>
  );
}

/**
 * The suite rail on the project overview, as a disclosure below `md`.
 *
 * F-43 stacked the rail above the case list (side by side left the list ~63px
 * wide on a phone). That fixed the overflow but pushed the cases table ~630px
 * down, below the fold. Collapsed-by-default puts the table back on the first
 * screen and leaves the tree one tap away.
 *
 * Two deliberate calls, per the F-43 follow-up note:
 * - **Collapsed by default**, not open: the table is the reason the page exists.
 * - **State is not persisted.** Tapping a suite navigates, and arriving at the
 *   filtered cases with the rail shut is the wanted end state — a remembered
 *   "open" would put the user back below the fold on every navigation.
 *
 * From `md` up the toggle is `display:none` and the panel is forced open, so
 * the desktop box tree is exactly what it was before this component existed
 * (guarded by TC-E2E-85) — unless the user hid the rail, see SuiteRailLayout.
 */
export function SuiteRail({
  slug,
  children,
}: {
  slug: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const { hidden, setHidden } = useContext(SuiteRailContext);

  return (
    <aside
      data-testid="suite-rail"
      className={`w-full shrink-0 space-y-4 md:w-64 ${hidden ? "md:hidden" : ""}`}
    >
      <div className="rounded-xl border border-hairline bg-surface p-4">
        {/* Toggle and heading are separate nodes on purpose: at ≥md the button
            is display:none and the <h3> is the old markup, unchanged. */}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls="suite-rail-panel"
          data-testid="suite-rail-toggle"
          className="flex min-h-[44px] w-full items-center justify-between gap-2 text-xs font-semibold uppercase text-content-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring md:hidden"
        >
          Test Suites
          {/* Same chevron glyph as the per-suite toggles in SuiteTree. */}
          <svg
            viewBox="0 0 20 20"
            aria-hidden
            fill="currentColor"
            className={`h-3.5 w-3.5 motion-safe:transition-transform motion-safe:duration-panel motion-safe:ease-tf-out ${
              open ? "rotate-90" : ""
            }`}
          >
            <path d="M7 5l6 5-6 5V5z" />
          </svg>
        </button>
        <div className="mb-3 hidden items-center justify-between gap-2 md:flex">
          <h3 className="text-xs font-semibold uppercase text-content-subtle">
            Test Suites
          </h3>
          <Tooltip content="Hide test suites" className="inline-flex">
            <button
              type="button"
              onClick={() => setHidden(true)}
              data-testid="suite-rail-hide"
              aria-label="Hide test suites"
              className="-my-1 grid h-6 w-6 place-items-center rounded text-content-subtle hover:bg-surface-muted hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-ring"
            >
              <PanelIcon />
            </button>
          </Tooltip>
        </div>
        <div
          id="suite-rail-panel"
          className={`${open ? "block" : "hidden"} mt-3 md:mt-0 md:block`}
        >
          {children}
        </div>
      </div>
      {/* F-04: reusable step blocks library */}
      <Link
        href={`/projects/${slug}/cases/shared-steps`}
        data-testid="shared-steps-link"
        className={`${open ? "block" : "hidden"} rounded-xl border border-hairline bg-surface px-4 py-3 text-sm text-content hover:border-accent-ring hover:text-accent-soft-fg md:block`}
      >
        ⛓ Shared Steps
      </Link>
    </aside>
  );
}
