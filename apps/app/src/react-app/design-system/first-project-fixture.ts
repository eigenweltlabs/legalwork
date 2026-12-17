import type { FirstProjectSuggestion } from "@legalwork/types/workspace";

const renewal = "Riverside lease renewal [MAT-771]";
const agreement = "Alder supplier agreement draft.docx";
const trademark = "Atlas trademark application";

export const previewFirstProjects: FirstProjectSuggestion[] = [
  { name: "Riverside lease renewal", client: "Northbank Studio", matter: "Commercial lease", starters: [
    { action: "reply", topic: "the proposed rent increase", reference: renewal },
    { action: "continue", topic: "the Riverside lease", reference: "Riverside lease draft.docx" },
    { action: "tasks", topic: "the renewal deadline", reference: renewal },
  ] },
  { name: "Alder supplier agreement", client: "Alder Works", matter: null, starters: [
    { action: "continue", topic: "the supplier agreement", reference: agreement },
    { action: "review", topic: "the Alder agreement", reference: agreement },
    { action: "extract", topic: "the supplier agreement", reference: agreement },
  ] },
  { name: "Atlas trademark", client: null, matter: null, starters: [
    { action: "tasks", topic: "the Atlas filing", reference: trademark },
    { action: "reply", topic: "the trademark classes", reference: trademark },
    { action: "recap", topic: "prior registrations", reference: trademark },
  ] },
];
