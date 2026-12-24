import { SubmissionIntro } from "@/components/SubmissionIntro";
import { localizedAlternates } from "@/lib/seo";
export const metadata = {
  title: "Submit a festival",
  description: "Suggest a European rock or metal festival using an official source.",
  alternates: { canonical: "/submit/", languages: localizedAlternates("/submit/") },
};
export default function SubmitPage() {
  return <SubmissionIntro />;
}
