import { Children, type ReactNode } from "react";

/** A labelled page section that starts collapsed; its heading is the native disclosure control. */
export function CollapsibleSection({
  id,
  title,
  className,
  children,
}: {
  id: string;
  title: string;
  className: string;
  children: ReactNode;
}) {
  // A control that opens nothing would mislead the reader.
  if (!Children.toArray(children).length) return null;
  return (
    <section className={className} aria-labelledby={id}>
      <details className="collapsibleSection">
        <summary>
          <h2 id={id}>{title}</h2>
        </summary>
        {children}
      </details>
    </section>
  );
}
