"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/** Jeda sebelum tooltip pertama muncul. */
const OPEN_DELAY = 400;
/** Setelah satu tooltip tampil, tooltip berikutnya dalam jendela ini muncul
 *  tanpa jeda, jadi menyapu daftar suite/case terasa langsung. */
const WARM_WINDOW = 300;
const GAP = 6;
const VIEWPORT_PAD = 8;

let lastHiddenAt = 0;

type Pos = { top: number; left: number; placement: "top" | "bottom" };

/**
 * Tooltip teks ringan untuk item yang namanya bisa terpotong (suite, case).
 *
 * Dirender lewat portal dengan `position: fixed` karena pemakainya ada di dalam
 * kontainer `overflow` (tree suite yang scroll, tabel case yang scroll
 * horizontal): tooltip absolut biasa akan terpotong di sana.
 *
 * Isinya mengulang teks yang sudah ada di elemen, jadi tooltip `aria-hidden`:
 * pembaca layar sudah membacakan nama lengkapnya dari link itu sendiri.
 */
export function Tooltip({
  content,
  children,
  className = "inline-flex min-w-0 max-w-full",
}: {
  content: ReactNode;
  children: ReactNode;
  /** Kelas untuk span pembungkus (default: inline, bisa menyusut). */
  className?: string;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<Pos | null>(null);

  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  const show = useCallback(() => {
    clearTimer();
    const warm = Date.now() - lastHiddenAt < WARM_WINDOW;
    if (warm) setOpen(true);
    else timer.current = setTimeout(() => setOpen(true), OPEN_DELAY);
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setOpen((was) => {
      if (was) lastHiddenAt = Date.now();
      return false;
    });
    setPos(null);
  }, []);

  useEffect(() => clearTimer, []);

  // Ukur setelah tooltip ter-render (masih tak terlihat), lalu tempatkan di atas
  // anchor; balik ke bawah kalau tidak muat, dan jepit di dalam viewport.
  useLayoutEffect(() => {
    if (!open) return;
    const a = anchorRef.current?.getBoundingClientRect();
    const t = tipRef.current?.getBoundingClientRect();
    if (!a || !t) return;
    const vw = window.innerWidth;
    let placement: Pos["placement"] = "top";
    let top = a.top - t.height - GAP;
    if (top < VIEWPORT_PAD) {
      placement = "bottom";
      top = a.bottom + GAP;
    }
    const left = Math.min(
      Math.max(a.left + a.width / 2 - t.width / 2, VIEWPORT_PAD),
      vw - t.width - VIEWPORT_PAD,
    );
    setPos({ top, left, placement });
  }, [open]);

  // Posisi fixed basi begitu halaman/kontainer di-scroll: tutup saja.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && hide();
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, hide]);

  return (
    <span
      ref={anchorRef}
      className={className}
      onPointerEnter={(e) => e.pointerType === "mouse" && show()}
      onPointerLeave={hide}
      // Klik/drag (baris case bisa di-drag) menutup tooltip.
      onPointerDown={hide}
      onDragStart={hide}
      onFocus={(e) => e.target.matches(":focus-visible") && show()}
      onBlur={hide}
    >
      {children}
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={tipRef}
            aria-hidden
            data-testid="tooltip"
            data-placement={pos?.placement}
            data-shown={pos ? "true" : "false"}
            style={{ top: pos?.top ?? 0, left: pos?.left ?? 0 }}
            className="tf-tooltip pointer-events-none fixed z-[100] max-w-xs break-words rounded-md bg-content-strong px-2 py-1 text-xs font-medium leading-snug text-surface shadow-lg"
          >
            {content}
          </div>,
          document.body,
        )}
    </span>
  );
}
