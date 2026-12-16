/**
 * Resolved workspace or project locator from field arguments
 */
export type WorkspaceLocator =
  | { kind: 'workspace'; id: string }
  | { kind: 'project'; id: string };

/**
 * Explicit locator configuration from @requireAdmin / @requireUserInWorkspace
 */
export interface WorkspaceLocatorConfig {
  /**
   * Dot paths to single workspace id values (e.g. "workspaceId", "input.workspaceId")
   */
  workspaceArgs: string[];

  /**
   * Dot paths to single project id values (e.g. "projectId", "id", "input.projectId")
   */
  projectArgs: string[];

  /**
   * Dot paths to arrays of workspace ids (e.g. "ids")
   */
  workspaceIdListArgs: string[];
}

/**
 * Read a nested value from field args by a dot path
 *
 * @param args - GraphQL field arguments object
 * @param path - dot path such as "input.projectId"
 * @returns value at the path, or undefined when missing
 */
export function getArgByPath(args: Record<string, unknown>, path: string): unknown {
  const segments = path.split('.');
  let current: unknown = args;

  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }

    current = (current as Record<string, unknown>)[segment];
  }

  return current;
}

/**
 * Normalize directive argument lists from GraphQL (null/undefined → [])
 *
 * @param value - directive argument value
 * @returns string array
 */
export function normalizeArgList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/**
 * Ensure the directive declares at least one locator path
 *
 * @param config - locator configuration from the directive
 * @param directiveName - directive name for error messages
 * @param typeName - parent type name
 * @param fieldName - field name
 */
export function assertLocatorConfig(
  config: WorkspaceLocatorConfig,
  directiveName: string,
  typeName: string,
  fieldName: string
): void {
  const hasConfig =
    config.workspaceArgs.length > 0 ||
    config.projectArgs.length > 0 ||
    config.workspaceIdListArgs.length > 0;

  if (!hasConfig) {
    throw new Error(
      `@${directiveName} on ${typeName}.${fieldName} requires workspaceArgs, projectArgs, or workspaceIdListArgs`
    );
  }
}

/**
 * Collect locators from args using the explicit directive configuration.
 * Every configured path that yields a value becomes a locator that must pass.
 * An explicit empty workspace id list still counts as a configured locator source.
 *
 * @param args - GraphQL field arguments
 * @param config - explicit locator paths from the directive
 * @returns locators to authorize and whether an empty id-list was present
 */
export function collectConfiguredLocators(
  args: Record<string, unknown>,
  config: WorkspaceLocatorConfig
): { locators: WorkspaceLocator[]; hasEmptyIdList: boolean } {
  const locators: WorkspaceLocator[] = [];
  let hasEmptyIdList = false;

  for (const path of config.workspaceArgs) {
    const value = getArgByPath(args, path);

    if (typeof value === 'string' && value.length > 0) {
      locators.push({
        kind: 'workspace',
        id: value,
      });
    }
  }

  for (const path of config.projectArgs) {
    const value = getArgByPath(args, path);

    if (typeof value === 'string' && value.length > 0) {
      locators.push({
        kind: 'project',
        id: value,
      });
    }
  }

  for (const path of config.workspaceIdListArgs) {
    const value = getArgByPath(args, path);

    if (!Array.isArray(value)) {
      continue;
    }

    if (value.length === 0) {
      hasEmptyIdList = true;
      continue;
    }

    for (const workspaceId of value) {
      if (typeof workspaceId === 'string' && workspaceId.length > 0) {
        locators.push({
          kind: 'workspace',
          id: workspaceId,
        });
      }
    }
  }

  return {
    locators,
    hasEmptyIdList,
  };
}
