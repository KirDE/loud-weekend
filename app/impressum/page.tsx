import { LegalNotice, noticeMetadata } from "@/components/LegalNotice";

export function generateMetadata() {
  return noticeMetadata("impressum");
}

export default function Page() {
  return <LegalNotice page="impressum" />;
}
