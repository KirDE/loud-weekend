import { ErrorPage } from "@/components/ErrorPage";
import { errorPageCopy } from "@/lib/error-page-copy";
import { requestLanguage } from "@/lib/request-language";

export async function generateMetadata() {
  return {
    title: errorPageCopy[await requestLanguage()].missingTitle,
    robots: { index: false },
  };
}

export default function NotFound() {
  return <ErrorPage />;
}
