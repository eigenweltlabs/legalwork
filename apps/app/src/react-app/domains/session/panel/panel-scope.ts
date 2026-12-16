/** Workflow libraries own their tabs independently of the selected project's workbench. */
export function workflowsPanelKey(workspaceId: string) { return `workflows:${workspaceId}`; }

/** The Files page's viewer, beside the firm's documents. */
export function filesPanelKey(workspaceId: string) { return `files:${workspaceId}`; }

/** These workspaces keep inactive editors mounted, including unsaved Office documents. */
export function isWorkspacePanelScope(scope: string) {
  return scope.startsWith("workspace:") || scope.startsWith("workflows:") || scope.startsWith("timekeeping:") || scope.startsWith("files:");
}
