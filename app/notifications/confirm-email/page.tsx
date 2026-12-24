import { headers } from "next/headers";
import { EmailConfirmation } from "@/components/EmailConfirmation";
import { emailConfirmationCopy } from "@/lib/email-confirmation-copy";
import { isLanguage } from "@/lib/language-preference";

export async function generateMetadata() {
  const language = (await headers()).get("x-festival-locale");
  return {
    title: emailConfirmationCopy[isLanguage(language) ? language : "en"].title,
    robots: { index: false, follow: false },
  };
}

export default function ConfirmEmailPage() {
  return <EmailConfirmation />;
}
