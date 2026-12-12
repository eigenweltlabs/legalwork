import { describe, expect, it } from "vitest";
import { parseOrgPolicyEntries } from "../contract/index.ts";
import { recordSync } from "./policy.ts";

const entries = (policy: { records?: boolean; backOffice?: boolean; projects?: boolean }) => parseOrgPolicyEntries({
  ...(policy.records === undefined ? {} : { "records.sync": { mode: "enforced", value: { enabled: policy.records } } }),
  ...(policy.backOffice === undefined ? {} : { "backOffice.sync": { mode: "enforced", value: { enabled: policy.backOffice } } }),
  ...(policy.projects === undefined ? {} : { "sharing.projects": { mode: "enforced", value: { allow: policy.projects } } }),
});

describe("whether a firm's records sync", () => {
  it("follows records.sync alone once it is set", () => {
    for (const backOffice of [undefined, true, false]) for (const projects of [undefined, true, false]) {
      expect(recordSync(entries({ records: true, backOffice, projects }), true)).toEqual({ backOffice: "on", projects: "on" });
      expect(recordSync(entries({ records: false, backOffice, projects }), true)).toEqual({ backOffice: "off", projects: "off" });
    }
  });

  it("follows each area's old policy until records.sync is set", () => {
    for (const projects of [undefined, true, false]) {
      // sharing.projects only limits sharing (assertProjectSharing): projects still sync.
      expect(recordSync(entries({ projects }), true)).toEqual({ backOffice: "on", projects: "on" });
      expect(recordSync(entries({ backOffice: true, projects }), true)).toEqual({ backOffice: "on", projects: "on" });
      expect(recordSync(entries({ backOffice: false, projects }), true)).toEqual({ backOffice: "off", projects: "on" });
    }
  });

  it("needs a subscription for both; one turned off says so first", () => {
    expect(recordSync(entries({}), false)).toEqual({ backOffice: "unsubscribed", projects: "unsubscribed" });
    expect(recordSync(entries({ records: true }), false)).toEqual({ backOffice: "unsubscribed", projects: "unsubscribed" });
    expect(recordSync(entries({ records: false }), false)).toEqual({ backOffice: "off", projects: "off" });
    expect(recordSync(entries({ backOffice: false, projects: false }), false)).toEqual({ backOffice: "off", projects: "unsubscribed" });
  });
});
