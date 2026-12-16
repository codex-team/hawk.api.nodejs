import { defaultFieldResolver, GraphQLSchema } from 'graphql';
import { mapSchema, MapperKind, getDirective } from '@graphql-tools/utils';
import { ResolverContextBase, UnknownGraphQLResolverResult } from '../types/graphql';
import { AuthenticationError, ForbiddenError } from 'apollo-server-express';

/**
 * Throw error from sync function
 *
 * @param error - error to throw
 */
function throwError(error: Error): void {
  throw error;
}

/**
 * Require an authenticated user id on the request context
 *
 * @param context - request context
 * @returns authenticated user id
 */
function requireUserId(context: ResolverContextBase): string {
  const userId = context.user?.id;

  if (!userId) {
    throw new AuthenticationError('You must be signed in to view this resource.');
  }

  return userId;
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
 * Resolve workspace or project id from field args.
 * Supports the argument shapes used by @requireUserInWorkspace fields.
 *
 * @param args - GraphQL field arguments
 * @returns locator describing how to authorize, or null when none is present
 */
function resolveWorkspaceLocator(args: {
  workspaceId?: string;
  projectId?: string;
  input?: {
    workspaceId?: string;
    projectId?: string;
  };
}): { kind: 'workspace'; id: string } | { kind: 'project'; id: string } | null {
  if (args.workspaceId) {
    return {
      kind: 'workspace',
      id: args.workspaceId,
    };
  }

  if (args.projectId) {
    return {
      kind: 'project',
      id: args.projectId,
    };
  }

  if (args.input?.projectId) {
    return {
      kind: 'project',
      id: args.input.projectId,
    };
  }

  if (args.input?.workspaceId) {
    return {
      kind: 'workspace',
      id: args.input.workspaceId,
    };
  }

  return null;
}

/**
 * Defines directive for checking user in workspace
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
    Directive for checking user in workspace
    """
    directive @${directiveName} on FIELD_DEFINITION
    `,
    requireUserInWorkspaceDirectiveTransformer: (schema: GraphQLSchema) =>
      mapSchema(schema, {
        [MapperKind.OBJECT_FIELD]: (fieldConfig, fieldName) => {
          const hasDirective = getDirective(schema, fieldConfig, directiveName)?.[0];

          if (hasDirective) {
            const { resolve = defaultFieldResolver } = fieldConfig;

            /**
             * New field resolver
             *
             * @param resolverArgs - default GraphQL resolver args
             */
            fieldConfig.resolve = async function (...resolverArgs): UnknownGraphQLResolverResult {
              const [, args, context] = resolverArgs;
              const locator = resolveWorkspaceLocator(args);

              if (!locator) {
                /**
                 * Fail closed: never skip membership when the workspace cannot
                 * be determined from the field arguments.
                 */
                throw new ForbiddenError(
                  `Cannot authorize field "${fieldName}": workspace or project id is required`
                );
              }

              if (locator.kind === 'workspace') {
                await checkUserInWorkspaceByWorkspaceId(context, locator.id);
              } else {
                await checkUserInWorkspaceByProjectId(context, locator.id);
              }

              return resolve.apply(this, resolverArgs);
            };
          }

          return fieldConfig;
        },
      }),
  };
}
