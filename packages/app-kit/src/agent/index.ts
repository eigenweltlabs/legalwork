// The assistant's side of the kit, for the runtime and for tests of it outside the frame.
export { AGENT_CONTROL_ATTRIBUTE, AgentValueError, agentControl, type AgentControl } from "./registry";
export { MEMBER_ONLY_ATTRIBUTE, scan, valueText, type Outline } from "./outline";
export { answerAgent, use, view, type UseResult } from "./use";
