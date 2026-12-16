import { defaultFieldResolver, GraphQLSchema } from 'graphql';
import { mapSchema, MapperKind, getDirective } from '@graphql-tools/utils';
import { ResolverContextBase, UnknownGraphQLResolverResult } from '../types/graphql';
import { ForbiddenError } from 'apollo-server-express';
import { requireUserId } from './checkUser';
import {
  assertLocatorConfig,
  collectConfiguredLocators,
  normalizeArgPath,
  WorkspaceLocator,
  WorkspaceLocatorConfig
} from './workspaceLocators';

/**
 * Throw error from sync function
 *
 * @param error - error to throw
 */
function throwError(error: Error): void {
  throw error;
}

/**
 * Get user info about this user in workspace by workspaceId
 * Throw an error if it's has no any info
 *
 * @param context - request context
 * @param workspaceId - workspace id
 */
async function checkUserInWorkspaceByWorkspaceId(context: ResolverContextBase, workspaceId: string): Promise<void> {
  const userId = requireUserId(context);
  const workspace = await context.factories.workspacesFactory.findById(workspaceId);
  const workspaceMemberInfo = await workspace?.getMemberInfo(userId);

  if (!workspaceMemberInfo) {
    throwError(new ForbiddenError('You have no access to this workspace'));
  }
}

/**
 * Get user info about this user in project workspace by projectId
 * Throw an error if it's has no any info
 *
 * @param context - request context
 * @param projectId - project id
 */
export async function checkUserInWorkspaceByProjectId(context: ResolverContextBase, projectId: string): Promise<void> {
  const userId = requireUserId(context);
  const projectData = await context.factories.projectsFactory.findById(projectId);
  const workspaceId = projectData?.workspaceId.toString();

  if (!workspaceId) {
    throwError(new ForbiddenError('No workspace for this projectId'));

    return;
  }

  const workspace = await context.factories.workspacesFactory.findById(workspaceId);
  const workspaceMemberInfo = await workspace?.getMemberInfo(userId);

  if (!workspaceMemberInfo) {
    throwError(new ForbiddenError('You have no access to this workspace'));
  }
}

/**
 * Authorize the caller against every collected locator
 * @todo unify all Mutations to pass projectId in the same format (instead of "id" etc)
 *
 * @param context - request context
 * @param locators - workspace/project locators from args
 */
async function authorizeAllLocators(
  context: ResolverContextBase,
  locators: WorkspaceLocator[]
): Promise<void> {
  for (const locator of locators) {
    if (locator.kind === 'workspace') {
      await checkUserInWorkspaceByWorkspaceId(context, locator.id);
    } else {
      await checkUserInWorkspaceByProjectId(context, locator.id);
    }
  }
}

/**
 * Parse locator configuration from the directive AST arguments
 *
 * @param directiveArgs - raw directive arguments from getDirective
 * @returns normalized locator configuration
 */
function parseLocatorConfig(directiveArgs: Record<string, unknown> | undefined): WorkspaceLocatorConfig {
  return {
    workspaceArg: normalizeArgPath(directiveArgs?.workspaceArg),
    projectArg: normalizeArgPath(directiveArgs?.projectArg),
    workspaceIdListArg: normalizeArgPath(directiveArgs?.workspaceIdListArg),
  };
}

/**
 * Defines directive for checking user in workspace.
 *
 * Locator paths must be declared explicitly via workspaceArg, projectArg,
 * and/or workspaceIdListArg (dot paths supported). Every resolved locator
 * must pass. Missing configuration fails at schema build time.
 *
 * @param directiveName - directive name to use in the schema
 */
export default function requireUserInWorkspaceDirective(directiveName = 'requireUserInWorkspace'): {
  requireUserInWorkspaceDirectiveTypeDefs: string;
  requireUserInWorkspaceDirectiveTransformer: (schema: GraphQLSchema) => GraphQLSchema;
} {
  return {
    requireUserInWorkspaceDirectiveTypeDefs: `
    """
    Directive for checking user in workspace.
    Declare which args identify the workspace/project explicitly.
    """
    directive @${directiveName}(
      """
      Dot path to a workspace id argument, e.g. "workspaceId" or "input.workspaceId"
      """
      workspaceArg: String

      """
      Dot path to a project id argument, e.g. "projectId" or "input.projectId"
      """
      projectArg: String

      """
      Dot path to an array of workspace ids, e.g. "ids"
      """
      workspaceIdListArg: String
    ) on FIELD_DEFINITION
    `,
    requireUserInWorkspaceDirectiveTransformer: (schema: GraphQLSchema) =>
      mapSchema(schema, {
        [MapperKind.OBJECT_FIELD]: (fieldConfig, fieldName, typeName) => {
          const directiveArgs = getDirective(schema, fieldConfig, directiveName)?.[0] as
            | Record<string, unknown>
            | undefined;

          if (!directiveArgs) {
            return fieldConfig;
          }

          const locatorConfig = parseLocatorConfig(directiveArgs);

          assertLocatorConfig(locatorConfig, fieldConfig, directiveName, typeName, fieldName);

          const { resolve = defaultFieldResolver } = fieldConfig;

          /**
           * New field resolver
           *
           * @param resolverArgs - default GraphQL resolver args
           */
          fieldConfig.resolve = async function (...resolverArgs): UnknownGraphQLResolverResult {
            const [, args, context] = resolverArgs;

            /**
             * Authenticate first so expired tokens surface as
             * ACCESS_TOKEN_EXPIRED_ERROR and anonymous callers as
             * UNAUTHENTICATED, before locator / membership checks.
             */
            requireUserId(context);

            const {
              locators,
              hasEmptyIdList,
              missingConfiguredLocator,
            } = collectConfiguredLocators(args as Record<string, unknown>, locatorConfig);

            /**
             * Fail closed: every configured locator path must be present.
             * Empty workspaceIdListArg is the only allowed empty locator.
             */
            if (missingConfiguredLocator || (locators.length === 0 && !hasEmptyIdList)) {
              throw new ForbiddenError(
                `Cannot authorize field "${fieldName}": workspace or project id is required`
              );
            }

            await authorizeAllLocators(context, locators);

            return resolve.apply(this, resolverArgs);
          };

          return fieldConfig;
        },
      }),
  };
}
