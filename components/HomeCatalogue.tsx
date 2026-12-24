"use client";

import { useMemo, type ComponentProps } from "react";
import { unpackHomeCatalogue, type HomePayload } from "@/lib/home-payload";
import { HomeContent } from "./HomeContent";

export function HomeCatalogue({
  catalogue,
  ...props
}: { catalogue: HomePayload } & Pick<ComponentProps<typeof HomeContent>, "years" | "freshness">) {
  const content = useMemo(() => unpackHomeCatalogue(catalogue), [catalogue]);
  return <HomeContent {...content} {...props} />;
}
