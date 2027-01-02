"use client";

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Closes the details that were opened last. Only one block shows them, or they would cover each other. */
let closeLast = () => {};

/**
 * A block that ends with an icon button. Hover, focus and a tap show its details. They stay until the pointer and the
 * focus have left, or until Escape or a press elsewhere closes them (WCAG 2.2, 1.4.13). The class of the block has to
 * set position: relative. The details take its width and stand below it, or above it if they fit only there.
 */
export function StatusTooltip({
  className,
  children,
  name,
  icon,
  details,
}: {
  className: string;
  children: ReactNode;
  name: string;
  icon: ReactNode;
  details: ReactNode;
}) {
  const id = useId();
  const block = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [above, setAbove] = useState(false);
  const show = () => {
    closeLast();
    closeLast = () => setOpen(false);
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const { top, bottom } = block.current!.getBoundingClientRect();
    const height = tooltip.current!.offsetHeight;
    setAbove(height > window.innerHeight - bottom && height <= top);

    const listeners = new AbortController();
    const press = ({ target }: Event) => {
      const parts = [button.current, tooltip.current];
      if (!parts.some((part) => part?.contains(target as Node))) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", press, listeners);
    document.addEventListener("keydown", key, listeners);
    return () => listeners.abort();
  }, [open]);

  return (
    // The whole block keeps the details open, because the pointer crosses it on the way to them.
    <div
      ref={block}
      className={className}
      onMouseLeave={() => {
        if (document.activeElement !== button.current) setOpen(false);
      }}
    >
      {children}
      <button
        ref={button}
        type="button"
        aria-label={name}
        aria-describedby={id}
        onMouseEnter={show}
        onFocus={show}
        onClick={show}
        onBlur={() => {
          const hovered = [button.current, tooltip.current].some((part) => part?.matches(":hover"));
          if (!hovered) setOpen(false);
        }}
      >
        <svg
          width="1.25rem"
          height="1.25rem"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          {icon}
        </svg>
      </button>
      <div
        ref={tooltip}
        id={id}
        role="tooltip"
        hidden={!open}
        style={above ? { bottom: "100%" } : { top: "100%" }}
      >
        {details}
      </div>
    </div>
  );
}
