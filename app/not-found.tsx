import { headers } from "next/headers";
import { ErrorPage } from "@/components/ErrorPage";
import { errorPageCopy } from "@/lib/error-page-copy";
import { isLanguage } from "@/lib/language-preference";

export async function generateMetadata() {
  const language = (await headers()).get("x-festival-locale");
  return {
    title: errorPageCopy[isLanguage(language) ? language : "en"].missingTitle,
    robots: { index: false },
  };
}

export default function NotFound() {
  return <ErrorPage />;
}
