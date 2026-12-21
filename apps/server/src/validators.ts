import { ApiError } from "./errors.js";
import { connectorConfigVariables } from "./connector-config.js";

const SKILL_NAME_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const COMMAND_NAME_REGEX = /^[A-Za-z0-9_-]+$/;
const MCP_NAME_REGEX = /^[A-Za-z0-9_-]+$/;

export function isValidSkillName(name: string): boolean {
  return Boolean(name) && name.length <= 200 && SKILL_NAME_REGEX.test(name);
}

export function validateSkillName(name: string): void {
  if (!isValidSkillName(name)) {
    throw new ApiError(400, "invalid_skill_name", "Skill name must be kebab-case (1-200 chars)");
  }
}

export function validateDescription(description: string | undefined): void {
  if (!description || description.length < 1 || description.length > 1024) {
    throw new ApiError(422, "invalid_description", "Description must be 1-1024 characters");
  }
}

export function validatePluginSpec(spec: string): void {
  if (!spec || spec.trim().length === 0) {
    throw new ApiError(400, "invalid_plugin_spec", "Plugin spec is required");
  }
}

export function sanitizeCommandName(name: string): string {
  const trimmed = name.trim().replace(/^\/+/, "");
  return trimmed;
}

export function validateCommandName(name: string): void {
  if (!name || !COMMAND_NAME_REGEX.test(name)) {
    throw new ApiError(400, "invalid_command_name", "Command name must be alphanumeric with _ or -");
  }
}

export function validateMcpName(name: string): void {
  if (!name || name.startsWith("-") || !MCP_NAME_REGEX.test(name)) {
    throw new ApiError(400, "invalid_mcp_name", "MCP name must be alphanumeric and not start with -");
  }
}

export function validateMcpConfig(config: Record<string, unknown>): void {
  const variables = connectorConfigVariables(config);
  if (config.disabled !== true && variables.length) throw new ApiError(400, "connector_setup_required", "Complete this connector's setup before enabling it.");
  const type = config.type;
  if (type !== "local" && type !== "remote") {
    throw new ApiError(400, "invalid_mcp_config", "MCP config type must be local or remote");
  }
  if (type === "local") {
    const command = config.command;
    if (
      !Array.isArray(command) ||
      command.length === 0 ||
      command.some((part) => typeof part !== "string") ||
      typeof command[0] !== "string" || command[0].trim().length === 0
    ) {
      throw new ApiError(400, "invalid_mcp_config", "Local MCP requires command array");
    }
  }
  if (type === "remote") {
    const url = config.url;
    if (!url || typeof url !== "string" || url.trim().length === 0) {
      throw new ApiError(400, "invalid_mcp_config", "Remote MCP requires url");
    }
    const normalizedUrl = url.trim();
    if (url !== normalizedUrl) {
      throw new ApiError(400, "invalid_mcp_config", "Remote MCP url must not include surrounding whitespace");
    }
    if (config.disabled === true && connectorConfigVariables(normalizedUrl).length) return;
    if (!/^https?:\/\//i.test(normalizedUrl)) {
      throw new ApiError(400, "invalid_mcp_config", "Remote MCP url must start with http(s)://");
    }
    // A templated URL like https://{instance}.highq.com/{site}/mcp parses fine via
    // `new URL` (host becomes "{instance}.highq.com") but is an unfilled placeholder.
    // The engine then POSTs the OAuth handshake to a host that can't resolve and
    // surfaces a scary "Unexpected server error". Reject it so the firm fills in its
    // instance/tenant first.
    if (/[{}]/.test(normalizedUrl)) {
      throw new ApiError(400, "invalid_mcp_config", "Remote MCP url still contains a placeholder (e.g. {instance}); fill in your instance/tenant before connecting");
    }
    try {
      const parsed = new URL(normalizedUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new ApiError(400, "invalid_mcp_config", "Remote MCP url must use http(s)");
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, "invalid_mcp_config", "Remote MCP requires a valid url");
    }
  }
}
