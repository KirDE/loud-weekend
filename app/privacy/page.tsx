import { LegalNotice, noticeMetadata } from "@/components/LegalNotice";

export function generateMetadata() {
  return noticeMetadata("privacy");
}

export default function Page() {
  return <LegalNotice page="privacy" />;
}
