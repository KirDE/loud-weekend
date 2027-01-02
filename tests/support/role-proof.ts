export const editionYear = 2027;
export const document = {
  stepId: "main",
  url: "https://festival.example.test/edition/",
  format: "html",
  observedAt: "2026-12-09T14:00:00.000Z",
  body: "<article>Opening act</article>",
};
export const interval = { startDate: "2027-06-04", endDate: "2027-06-05" };
export const entry = { ...document, stepId: "entry" };
export const admission = {
  ...document,
  stepId: "admission",
  url: "https://festival.example.test/edition/tickets/",
  observedAt: "2026-12-09T14:00:01.000Z",
};
/** A verification that proves the facts of one document: the dates of the entry or the tickets. */
export const localProof = `function build(input) {
  const [document] = input.documents;
  if(input.documents.length !== 1) return {status:"withheld"};
  const {stepId:role,url,observedAt} = document;
  const interval = ${JSON.stringify(interval)};
  const facts = role === "entry" ? interval : {ticketsUrl:url,ticketStatus:"available"};
  return {status:"confirmed",editionYear:input.editionYear,interval,documents:[{role,url,observedAt}],
    claims:Object.entries(facts).map(([field,value])=>({role,field,value,excerpt:String(value)}))};
}`;
