"use client";

import { useState } from "react";
import {
  createFestivalLogoState,
  failFestivalLogo,
  festivalLogoInitials,
  festivalLogoKey,
} from "../lib/festival-logo-state";
import type { Language } from "../lib/language-preference";

const logoLabel: Record<Language, (name: string) => string> = {
  en: (name) => `${name} logo`,
  de: (name) => `Logo von ${name}`,
  ru: (name) => `Логотип ${name}`,
};

type FestivalLogoProps = {
  slug: string;
  name: string;
  hasLogo: boolean | undefined;
  large?: boolean;
  language?: Language;
};

export function FestivalLogo(props: FestivalLogoProps) {
  return <FestivalLogoImage key={festivalLogoKey(props.slug, props.name)} {...props} />;
}

function FestivalLogoImage({
  slug,
  name,
  hasLogo,
  large = false,
  language = "en",
}: FestivalLogoProps) {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";
  const [state, setState] = useState(() => createFestivalLogoState(slug, basePath));
  const src = hasLogo ? state.src : null;
  const fail = (failedSrc: string) => setState((current) => failFestivalLogo(current, failedSrc));
  return (
    <div className={`festivalLogo ${large ? "large" : ""}`}>
      {src === null ? (
        <span role="img" aria-label={logoLabel[language](name)}>
          {festivalLogoInitials(name)}
        </span>
      ) : (
        <img
          key={src}
          loading={large ? undefined : "lazy"}
          src={src}
          alt={logoLabel[language](name)}
          width={large ? 114 : 50}
          height={large ? 84 : 36}
          // The error event of a request that failed before hydration never reaches onError.
          ref={(image) => {
            if (image?.complete && image.naturalWidth === 0) fail(src);
          }}
          onError={() => fail(src)}
        />
      )}
    </div>
  );
}
