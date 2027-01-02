import { SubmissionIntro } from "@/components/SubmissionIntro";
import { notificationProviderState } from "@/lib/notification-providers";
import { requestLanguage } from "@/lib/request-language";

const text = {
  en: {
    title: "Submit a festival",
    description: "Suggest a European rock or metal festival using an official source.",
  },
  de: {
    title: "Festival vorschlagen",
    description:
      "Schlage ein europäisches Rock- oder Metal-Festival mit einer offiziellen Quelle vor.",
  },
  ru: {
    title: "Предложить фестиваль",
    description: "Предложите европейский рок- или метал-фестиваль с официальным источником.",
  },
};

export async function generateMetadata() {
  return { ...text[await requestLanguage()], alternates: { canonical: "/submit/" } };
}

export default function SubmitPage() {
  return <SubmissionIntro repliesByEmail={notificationProviderState().EMAIL} />;
}
