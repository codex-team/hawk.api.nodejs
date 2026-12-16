import { defaultFieldResolver, GraphQLSchema } from 'graphql';
import { mapSchema, MapperKind, getDirective } from '@graphql-tools/utils';
import { ResolverContextBase, ResolverContextWithUser, UnknownGraphQLResolverResult } from '../types/graphql';
import { ForbiddenError, UserInputError } from 'apollo-server-express';
import WorkspaceModel from '../models/workspace';
import { requireUserId } from './checkUser';
import {
  assertLocatorConfig,
  collectConfiguredLocators,
  normalizeArgPath,
  WorkspaceLocator,
  WorkspaceLocatorConfig
} from './workspaceLocators';

/**
 * Require an authenticated user before admin checks.
 * Preserves AccessTokenExpiredError for expired JWTs.
 *
 * @param context - resolver context
 */
function requireAuthenticatedUser(context: ResolverContextBase): asserts context is ResolverContextWithUser {
  requireUserId(context);
}

/**
 * Check is user admin via workspace id
 *
 * @param context - resolver context
 * @param workspaceId - workspace id to check
 */
async function checkByWorkspaceId(context: ResolverContextWithUser, workspaceId: string): Promise<void> {
  const workspace = await context.factories.workspacesFactory.findById(workspaceId);

  if (!workspace) {
    throw new UserInputError('There is no workspace with that id');
  }

  const member = await workspace.getMemberInfo(context.user.id);

  if (!member || WorkspaceModel.isPendingMember(member)) {
    throw new ForbiddenError('You are not a member of this workspace');
  }

  if (!member.isAdmin) {
    throw new ForbiddenError('Not enough permissions');
  }
}

/**
 * Check is user admin via project id
 *
 * @param context - resolver context
 * @param projectId - project id to check
 */
async function checkByProjectId(context: ResolverContextWithUser, projectId: string): Promise<void> {
  const project = await context.factories.projectsFactory.findById(projectId);

  if (!project) {
    throw new UserInputError('There is no project with provided ID');
  }

  await checkByWorkspaceId(context, project.workspaceId.toString());
}

/**
 * Authorize the caller against every collected locator
 *
 * @param context - authenticated resolver context
 * @param locators - workspace/project locators from args
 */
async function authorizeAllLocators(
  context: ResolverContextWithUser,
  locators: WorkspaceLocator[]
): Promise<void> {
  for (const locator of locators) {
    if (locator.kind === 'workspace') {
      await checkByWorkspaceId(context, locator.id);
    } else {
      await checkByProjectId(context, locator.id);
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
 * Defines directive for accessing to a field only for admins.
 *
 * Locator paths must be declared explicitly via workspaceArg, projectArg,
 * and/or workspaceIdListArg (dot paths supported). Every resolved locator
 * must pass. An empty workspace id list authorizes nothing and returns no
 * foreign data. Missing configuration fails at schema build time.
 *
 * @param directiveName - directive name to use in the schema
 */
export default function requireAdminDirective(directiveName = 'requireAdmin'): {
  requireAdminDirectiveTypeDefs: string;
  requireAdminDirectiveTransformer: (schema: GraphQLSchema) => GraphQLSchema;
} {
  return {
    requireAdminDirectiveTypeDefs: `
    """
    Access to the field only for admins.
    Declare which args identify the workspace/project explicitly.
    """
    directive @${directiveName}(
      """
      Dot path to a workspace id argument, e.g. "workspaceId" or "input.workspaceId"
      """
      workspaceArg: String

      """
      Dot path to a project id argument, e.g. "projectId", "id", or "input.projectId"
      """
      projectArg: String

      """
      Dot path to an array of workspace ids, e.g. "ids"
      """
      workspaceIdListArg: String
    ) on FIELD_DEFINITION
    `,
    requireAdminDirectiveTransformer: (schema: GraphQLSchema) =>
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

          const {
            resolve = defaultFieldResolver,
          } = fieldConfig;

          /**
           * New field resolver
           *
           * @param resolverArgs - default GraphQL resolver args
           */
          fieldConfig.resolve = async (...resolverArgs): UnknownGraphQLResolverResult => {
            const [, args, context] = resolverArgs;

            /**
             * Authenticate first so expired tokens surface as
             * ACCESS_TOKEN_EXPIRED_ERROR before locator checks.
             */
            requireAuthenticatedUser(context);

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

            return resolve(...resolverArgs);
          };

          return fieldConfig;
        },
      }),
  };
}
