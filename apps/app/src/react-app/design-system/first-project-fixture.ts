import type { FirstProjectSuggestion } from "@legalwork/types/workspace";

// Recorded Luna responses to fictional examples. Only used by the dev preview pages.
export const previewFirstProjects: FirstProjectSuggestion[] = [
  { name: "Riverside lease renewal", client: "Northbank Studio", matter: null, starters: [
    { title: "Draft Riverside’s rent counterproposal", icon: "mail",
      prompt: "Draft a response to the landlord proposing a rent increase of no more than 3% for the Riverside lease renewal. Use the MAT-771 correspondence and leave the draft here for review." },
    { title: "Draft a two-year break clause", icon: "document",
      prompt: "Using the Riverside lease renewal correspondence under MAT-771, draft a possible clause giving Northbank Studio a right to terminate after two years. Leave the wording here for review." },
    { title: "Assess the proposed rent increase", icon: "list",
      prompt: "Analyze the landlord’s proposed 8% rent increase for the Riverside lease renewal against Northbank Studio’s stated 3% limit, and identify useful negotiation points. Use the MAT-771 correspondence and provide the analysis here for review." },
  ] },
  { name: "Alder supplier agreement", client: null, matter: "Supplier agreement", starters: [
    { title: "Review the Alder supplier agreement", icon: "document",
      prompt: "Find and read “Alder supplier agreement draft.docx” in connected storage, then identify key risks, unclear terms, and points that may need negotiation. Provide your analysis in chat for review." },
    { title: "Summarize the supplier agreement terms", icon: "list",
      prompt: "Find and read “Alder supplier agreement draft.docx” in connected storage, then summarize its main obligations, commercial terms, and any deadlines stated in the document. Provide the summary in chat for review." },
    { title: "Draft revisions to the supplier agreement", icon: "document",
      prompt: "Find and read “Alder supplier agreement draft.docx” in connected storage, then suggest specific wording for any provisions that should be clarified or revised. Show the proposed changes in chat for review." },
  ] },
  { name: "Atlas EU trademark", client: null, matter: null, starters: [
    { title: "Assess Atlas classes 9 and 42", icon: "list",
      prompt: "Assess whether Atlas’s downloadable software and browser-based service should be covered by EU trademark classes 9 and 42. Use the Atlas Markenanmeldung correspondence and explain any distinction between the goods and services." },
    { title: "List missing application details", icon: "document",
      prompt: "Based on the Atlas Markenanmeldung correspondence, list the information still needed to prepare the EU trademark application for the software. Separate essential details from helpful extras." },
    { title: "Draft an Atlas filing checklist", icon: "list",
      prompt: "Create a concise preparation checklist for the Atlas EU trademark application, covering the downloadable software and browser-based service. Use the Atlas Markenanmeldung correspondence and leave the checklist here for review." },
  ] },
];
