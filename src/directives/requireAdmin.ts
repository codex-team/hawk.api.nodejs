import { defaultFieldResolver, GraphQLSchema } from 'graphql';
import { mapSchema, MapperKind, getDirective } from '@graphql-tools/utils';
import { ResolverContextBase, ResolverContextWithUser, UnknownGraphQLResolverResult } from '../types/graphql';
import { ForbiddenError, UserInputError } from 'apollo-server-express';
import WorkspaceModel from '../models/workspace';
import { requireUserId } from './checkUser';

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
 * Defines directive for accessing to a field only for admins
 *
 * Order to check workspace or project id:
 * 1) args.workspaceId
 * 2) args.input.workspaceId
 * 3) args.projectId
 * 4) args.input.projectId
 * 5) args.id (treated as project id)
 * 6) args.ids (workspace ids array; each entry is checked)
 *
 * If none of these are present, authorization fails closed.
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
    Access to the field only for admins
    """
    directive @${directiveName} on FIELD_DEFINITION
    `,
    requireAdminDirectiveTransformer: (schema: GraphQLSchema) =>
      mapSchema(schema, {
        [MapperKind.OBJECT_FIELD]: (fieldConfig, fieldName) => {
          const hasDirective = getDirective(schema, fieldConfig, directiveName)?.[0];

          if (hasDirective) {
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

              if (args.workspaceId) {
                await checkByWorkspaceId(context, args.workspaceId);
              } else if (args.input?.workspaceId) {
                await checkByWorkspaceId(context, args.input.workspaceId);
              } else if (args.projectId) {
                await checkByProjectId(context, args.projectId);
              } else if (args.input?.projectId) {
                await checkByProjectId(context, args.input.projectId);
              } else if (args.id) {
                /**
                 * Several project mutations pass the project id as `id`
                 */
                await checkByProjectId(context, args.id);
              } else if (Array.isArray(args.ids)) {
                /**
                 * Queries like businessOperations(ids: [ID!]) authorize each
                 * requested workspace. An empty list authorizes nothing and
                 * returns no foreign data.
                 */
                for (const workspaceId of args.ids) {
                  await checkByWorkspaceId(context, workspaceId);
                }
              } else {
                throw new ForbiddenError(
                  `Cannot authorize field "${fieldName}": workspace or project id is required`
                );
              }

              return resolve(...resolverArgs);
            };
          }

          return fieldConfig;
        },
      }),
  };
}
