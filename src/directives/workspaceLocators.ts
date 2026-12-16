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
   * Dot path to a single workspace id (e.g. "workspaceId", "input.workspaceId")
   */
  workspaceArg?: string;

  /**
   * Dot path to a single project id (e.g. "projectId", "id", "input.projectId")
   */
  projectArg?: string;

  /**
   * Dot path to an array of workspace ids (e.g. "ids")
   */
  workspaceIdListArg?: string;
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
 * Normalize an optional directive string argument
 *
 * @param value - directive argument value
 * @returns non-empty string or undefined
 */
export function normalizeArgPath(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : undefined;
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
  const hasConfig = Boolean(config.workspaceArg || config.projectArg || config.workspaceIdListArg);

  if (!hasConfig) {
    throw new Error(
      `@${directiveName} on ${typeName}.${fieldName} requires workspaceArg, projectArg, or workspaceIdListArg`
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

  if (config.workspaceArg) {
    const value = getArgByPath(args, config.workspaceArg);

    if (typeof value === 'string' && value.length > 0) {
      locators.push({
        kind: 'workspace',
        id: value,
      });
    }
  }

  if (config.projectArg) {
    const value = getArgByPath(args, config.projectArg);

    if (typeof value === 'string' && value.length > 0) {
      locators.push({
        kind: 'project',
        id: value,
      });
    }
  }

  if (config.workspaceIdListArg) {
    const value = getArgByPath(args, config.workspaceIdListArg);

    if (Array.isArray(value)) {
      if (value.length === 0) {
        hasEmptyIdList = true;
      } else {
        for (const workspaceId of value) {
          if (typeof workspaceId === 'string' && workspaceId.length > 0) {
            locators.push({
              kind: 'workspace',
              id: workspaceId,
            });
          }
        }
      }
    }
  }

  return {
    locators,
    hasEmptyIdList,
  };
}
