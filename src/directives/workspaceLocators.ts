import {
  GraphQLFieldConfig,
  GraphQLInputType,
  GraphQLNamedType,
  getNamedType,
  getNullableType,
  isInputObjectType,
  isListType
} from 'graphql';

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
 * Expected leaf shape for a configured locator path
 */
type LocatorLeafKind = 'scalar' | 'list';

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
 * Whether a named GraphQL type is ID or String
 *
 * @param type - named GraphQL type
 * @returns true when the type is ID or String
 */
function isIdOrStringNamedType(type: GraphQLNamedType): boolean {
  return type.name === 'ID' || type.name === 'String';
}

/**
 * Resolve a configured locator path against field args and nested input types
 *
 * @param fieldConfig - GraphQL field config whose args are inspected
 * @param path - dot path from the directive
 * @param directiveName - directive name for error messages
 * @param typeName - parent type name
 * @param fieldName - field name
 * @returns leaf input type at the end of the path
 */
function resolveLocatorPathType(
  fieldConfig: GraphQLFieldConfig<unknown, unknown>,
  path: string,
  directiveName: string,
  typeName: string,
  fieldName: string
): GraphQLInputType {
  const segments = path.split('.');

  if (segments.some((segment) => segment.length === 0)) {
    throw new Error(
      `@${directiveName} on ${typeName}.${fieldName}: invalid argument path "${path}"`
    );
  }

  const fieldArgs = fieldConfig.args || {};
  const firstSegment = segments[0];
  const rootArg = fieldArgs[firstSegment];

  if (!rootArg) {
    throw new Error(
      `@${directiveName} on ${typeName}.${fieldName}: argument path "${path}" does not exist (missing argument "${firstSegment}")`
    );
  }

  let currentType: GraphQLInputType = rootArg.type as GraphQLInputType;

  for (let index = 1; index < segments.length; index++) {
    const segment = segments[index];
    const namedType = getNamedType(currentType);

    if (!isInputObjectType(namedType)) {
      const prefix = segments.slice(0, index).join('.');

      throw new Error(
        `@${directiveName} on ${typeName}.${fieldName}: argument path "${path}" is invalid ("${prefix}" is type "${namedType.name}", not an input object)`
      );
    }

    const nextField = namedType.getFields()[segment];

    if (!nextField) {
      throw new Error(
        `@${directiveName} on ${typeName}.${fieldName}: argument path "${path}" does not exist (missing field "${segment}" on input type "${namedType.name}")`
      );
    }

    currentType = nextField.type;
  }

  return currentType;
}

/**
 * Validate that a resolved leaf type matches the expected locator shape
 *
 * @param leafType - GraphQL input type at the end of the path
 * @param expected - scalar id/string vs list of id/string
 * @param path - configured path (for errors)
 * @param directiveName - directive name for error messages
 * @param typeName - parent type name
 * @param fieldName - field name
 */
function assertLocatorLeafType(
  leafType: GraphQLInputType,
  expected: LocatorLeafKind,
  path: string,
  directiveName: string,
  typeName: string,
  fieldName: string
): void {
  const nullableType = getNullableType(leafType);

  if (expected === 'scalar') {
    if (isListType(nullableType) || !isIdOrStringNamedType(getNamedType(nullableType))) {
      throw new Error(
        `@${directiveName} on ${typeName}.${fieldName}: argument path "${path}" must be ID or String`
      );
    }

    return;
  }

  if (!isListType(nullableType)) {
    throw new Error(
      `@${directiveName} on ${typeName}.${fieldName}: argument path "${path}" must be a list of ID or String`
    );
  }

  const itemNamedType = getNamedType(nullableType.ofType);

  if (!isIdOrStringNamedType(itemNamedType)) {
    throw new Error(
      `@${directiveName} on ${typeName}.${fieldName}: argument path "${path}" must be a list of ID or String`
    );
  }
}

/**
 * Ensure the directive declares valid locator paths that exist on the field
 *
 * @param config - locator configuration from the directive
 * @param fieldConfig - GraphQL field config for path resolution
 * @param directiveName - directive name for error messages
 * @param typeName - parent type name
 * @param fieldName - field name
 */
export function assertLocatorConfig(
  config: WorkspaceLocatorConfig,
  fieldConfig: GraphQLFieldConfig<unknown, unknown>,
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

  if (config.workspaceArg) {
    const leafType = resolveLocatorPathType(
      fieldConfig,
      config.workspaceArg,
      directiveName,
      typeName,
      fieldName
    );

    assertLocatorLeafType(leafType, 'scalar', config.workspaceArg, directiveName, typeName, fieldName);
  }

  if (config.projectArg) {
    const leafType = resolveLocatorPathType(
      fieldConfig,
      config.projectArg,
      directiveName,
      typeName,
      fieldName
    );

    assertLocatorLeafType(leafType, 'scalar', config.projectArg, directiveName, typeName, fieldName);
  }

  if (config.workspaceIdListArg) {
    const leafType = resolveLocatorPathType(
      fieldConfig,
      config.workspaceIdListArg,
      directiveName,
      typeName,
      fieldName
    );

    assertLocatorLeafType(
      leafType,
      'list',
      config.workspaceIdListArg,
      directiveName,
      typeName,
      fieldName
    );
  }
}

/**
 * Collect locators from args using the explicit directive configuration.
 * Every configured path must be present: a non-empty string for workspaceArg /
 * projectArg, or an array (possibly empty) for workspaceIdListArg. Missing
 * configured paths fail closed at request time. An empty workspace id list
 * authorizes nothing and returns no foreign data.
 *
 * @param args - GraphQL field arguments
 * @param config - explicit locator paths from the directive
 * @returns locators to authorize, empty-list flag, and missing-path flag
 */
export function collectConfiguredLocators(
  args: Record<string, unknown>,
  config: WorkspaceLocatorConfig
): {
  locators: WorkspaceLocator[];
  hasEmptyIdList: boolean;
  missingConfiguredLocator: boolean;
} {
  const locators: WorkspaceLocator[] = [];
  let hasEmptyIdList = false;
  let missingConfiguredLocator = false;

  if (config.workspaceArg) {
    const value = getArgByPath(args, config.workspaceArg);

    if (typeof value === 'string' && value.length > 0) {
      locators.push({
        kind: 'workspace',
        id: value,
      });
    } else {
      missingConfiguredLocator = true;
    }
  }

  if (config.projectArg) {
    const value = getArgByPath(args, config.projectArg);

    if (typeof value === 'string' && value.length > 0) {
      locators.push({
        kind: 'project',
        id: value,
      });
    } else {
      missingConfiguredLocator = true;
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
    } else {
      missingConfiguredLocator = true;
    }
  }

  return {
    locators,
    hasEmptyIdList,
    missingConfiguredLocator,
  };
}
