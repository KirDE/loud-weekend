import type { CSSProperties } from "react";

/** The characters that one line has to hold: the longest word, or a third of a long name. */
function lineLength(name: string) {
  const words = name.split(/\s|(?<=-)/).map((word) => word.length);
  return Math.max(Math.ceil(name.length / 3), ...words);
}

/** The name of a festival or an artist as the heading of its page, as large as the longest word allows. */
export function PageName({ name }: { name: string }) {
  return (
    <div className="festivalName" style={{ "--line-length": lineLength(name) } as CSSProperties}>
      <h1>{name}</h1>
    </div>
  );
}
