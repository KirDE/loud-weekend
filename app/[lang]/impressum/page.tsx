import { LegalNotice, noticeMetadata, type LocalizedPageProps } from "@/components/LegalNotice";

export function generateMetadata(props: LocalizedPageProps) {
  return noticeMetadata(props, "impressum");
}

export default function Page(props: LocalizedPageProps) {
  return <LegalNotice {...props} page="impressum" />;
}
