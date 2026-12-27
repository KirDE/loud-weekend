import { notFound } from "next/navigation";
import { AccountDataControls } from "@/components/AccountDataControls";
import { AccountSecurity } from "@/components/AccountSecurity";
import { currentUser } from "@/lib/auth";
import { accountDeletionEnabled } from "@/lib/account-deletion";
import { db } from "@/lib/db";
import { isLanguage } from "@/lib/language-preference";
import { legalLabels } from "@/lib/privacy-copy";
import { localizedNoticeAlternates, type LocalizedPageProps } from "@/components/LegalNotice";

export async function generateMetadata({ params }: LocalizedPageProps) {
  const { lang } = await params;
  if (!isLanguage(lang)) notFound();
  return {
    title: legalLabels[lang].account,
    robots: { index: false, follow: false },
    alternates: localizedNoticeAlternates(lang, "account-data"),
  };
}

export default async function Page({ params }: LocalizedPageProps) {
  const { lang } = await params;
  if (!isLanguage(lang)) notFound();
  const user = await currentUser();
  const signIn =
    user &&
    (await db.user.findUnique({
      where: { id: user.id },
      select: {
        email: true,
        passkeys: {
          orderBy: { createdAt: "asc" },
          select: { id: true, createdAt: true, lastUsedAt: true },
        },
        googleIdentity: { select: { createdAt: true } },
      },
    }));
  return (
    <article className="siteInformation" lang={lang}>
      <h1>{legalLabels[lang].account}</h1>
      <AccountDataControls
        lang={lang}
        signedIn={Boolean(user)}
        deletionEnabled={accountDeletionEnabled()}
        canSelfDelete={user?.role === "USER"}
      >
        {signIn && (
          <AccountSecurity
            lang={lang}
            email={signIn.email}
            passkeys={signIn.passkeys}
            googleLinked={Boolean(signIn.googleIdentity)}
          />
        )}
      </AccountDataControls>
    </article>
  );
}
