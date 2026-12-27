import { EmailConfirmation } from "@/components/EmailConfirmation";
import { emailConfirmationCopy } from "@/lib/email-confirmation-copy";
import { requestLanguage } from "@/lib/request-language";

export async function generateMetadata() {
  return {
    title: emailConfirmationCopy[await requestLanguage()].title,
    robots: { index: false, follow: false },
  };
}

export default function ConfirmEmailPage() {
  return <EmailConfirmation />;
}
