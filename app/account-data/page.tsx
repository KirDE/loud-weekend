import { AccountDataControls } from "@/components/AccountDataControls";
import { AccountSecurity } from "@/components/AccountSecurity";
import { currentUser } from "@/lib/auth";
import { accountDeletionEnabled } from "@/lib/account-deletion";
import { database } from "@/lib/database";
import { legalLabels } from "@/lib/privacy-copy";
import { requestLanguage } from "@/lib/request-language";

export async function generateMetadata() {
  const language = await requestLanguage();
  return {
    title: legalLabels[language].account,
    robots: { index: false, follow: false },
    alternates: { canonical: "/account-data/" },
  };
}

export default async function Page() {
  const language = await requestLanguage();
  const user = await currentUser();
  const signIn =
    user &&
    (await database.orm.public.User.where({ id: user.id })
      .select("email")
      .include("passkeys", (passkey) =>
        passkey.orderBy((row) => row.createdAt.asc()).select("id", "createdAt", "lastUsedAt"),
      )
      .include("googleIdentity", (identity) => identity.select("createdAt"))
      .first());
  return (
    <article className="siteInformation" lang={language}>
      <h1>{legalLabels[language].account}</h1>
      <AccountDataControls
        signedIn={Boolean(user)}
        deletionEnabled={accountDeletionEnabled()}
        canSelfDelete={user?.role === "USER"}
      >
        {signIn && (
          <AccountSecurity
            email={signIn.email}
            passkeys={signIn.passkeys}
            googleLinked={Boolean(signIn.googleIdentity)}
          />
        )}
      </AccountDataControls>
    </article>
  );
}
