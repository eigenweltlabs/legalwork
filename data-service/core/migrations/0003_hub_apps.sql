-- LegalWork apps in the Firm Hub: a kind of their own (hub/kinds.ts).
ALTER TYPE public.hub_item_kind ADD VALUE IF NOT EXISTS 'app';
