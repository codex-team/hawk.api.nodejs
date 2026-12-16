import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import allowAnonDirective from '../../src/directives/allowAnon';
import requireUserInWorkspaceDirective from '../../src/directives/requireUserInWorkspace';
import requireAdminDirective from '../../src/directives/requireAdmin';
import { errorCodes } from '../../src/errors';
import type { ResolverContextBase } from '../../src/types/graphql';

const { allowAnonDirectiveTypeDefs, allowAnonDirectiveTransformer } = allowAnonDirective();
const {
  requireUserInWorkspaceDirectiveTypeDefs,
  requireUserInWorkspaceDirectiveTransformer,
} = requireUserInWorkspaceDirective();
const {
  requireAdminDirectiveTypeDefs,
  requireAdminDirectiveTransformer,
} = requireAdminDirective();

const projectId = '5f0000000000000000000001';
const workspaceId = '5f0000000000000000000002';
const foreignWorkspaceId = '5f0000000000000000000098';
const memberUserId = '5f0000000000000000000003';
const outsiderUserId = '5f0000000000000000000099';

/**
 * Builds schema covering workspace locator shapes used in production
 *
 * @returns executable GraphQL schema with auth directives applied
 */
function buildSchema(): ReturnType<typeof makeExecutableSchema> {
  let schema = makeExecutableSchema({
    typeDefs: [
      allowAnonDirectiveTypeDefs,
      requireUserInWorkspaceDirectiveTypeDefs,
      requireAdminDirectiveTypeDefs,
      /* language=GraphQL */
      `
        type Project {
          id: ID!
          name: String!
        }

        type BusinessOperation {
          id: ID!
          workspaceId: ID!
        }

        type Query {
          project(projectId: ID!): Project @requireUserInWorkspace
          """
          Intentionally missing workspace/project args — must fail closed
          """
          danglingWorkspaceField(note: String): Project @requireUserInWorkspace
          businessOperations(ids: [ID!] = []): [BusinessOperation!]! @requireAdmin
          danglingAdminField(note: String): Project @requireAdmin
        }

        type Mutation {
          updateAssignee(input: UpdateAssigneeInput!): Project! @requireUserInWorkspace
          updateLastProjectVisit(projectId: ID!): Boolean! @requireUserInWorkspace
          updateProject(id: ID!, name: String!): Project! @requireAdmin
          toggleRule(input: RulePointer): Project @requireAdmin
        }

        input UpdateAssigneeInput {
          projectId: ID!
          eventId: ID!
        }

        input RulePointer {
          projectId: ID!
          ruleId: ID!
        }
      `,
    ],
    resolvers: {
      Query: {
        project: (_root, args) => ({
          id: args.projectId,
          name: 'Secret Project',
        }),
        danglingWorkspaceField: () => ({
          id: 'should-not-resolve',
          name: 'leak',
        }),
        businessOperations: (_root, args) => args.ids.map((id: string) => ({
          id: `op-${id}`,
          workspaceId: id,
        })),
        danglingAdminField: () => ({
          id: 'should-not-resolve',
          name: 'leak',
        }),
      },
      Mutation: {
        updateAssignee: (_root, args) => ({
          id: args.input.projectId,
          name: 'assigned',
        }),
        updateLastProjectVisit: () => true,
        updateProject: (_root, args) => ({
          id: args.id,
          name: args.name,
        }),
        toggleRule: (_root, args) => ({
          id: args.input.projectId,
          name: 'toggled',
        }),
      },
    },
  });

  schema = requireAdminDirectiveTransformer(schema);
  schema = allowAnonDirectiveTransformer(schema);
  schema = requireUserInWorkspaceDirectiveTransformer(schema);

  return schema;
}

/**
 * Build context for a signed-in user with membership limited to one workspace
 *
 * @param userId - authenticated user id
 * @param memberOf - workspace ids where getMemberInfo returns a membership
 * @param adminOf - workspace ids where the member is an admin
 * @returns resolver context
 */
function contextForUser(
  userId: string,
  memberOf: string[],
  adminOf: string[] = []
): ResolverContextBase {
  return {
    user: {
      id: userId,
      accessTokenExpired: false,
    },
    factories: {
      projectsFactory: {
        findById: jest.fn().mockImplementation(async (id: string) => {
          if (id !== projectId) {
            return null;
          }

          return {
            workspaceId: {
              toString: () => workspaceId,
            },
          };
        }),
      },
      workspacesFactory: {
        findById: jest.fn().mockImplementation(async (id: string) => {
          if (!memberOf.includes(id) && !adminOf.includes(id)) {
            return {
              getMemberInfo: jest.fn().mockResolvedValue(null),
            };
          }

          return {
            getMemberInfo: jest.fn().mockResolvedValue({
              isAdmin: adminOf.includes(id),
            }),
          };
        }),
      },
    } as unknown as ResolverContextBase['factories'],
  };
}

describe('workspace authorization fail-closed', () => {
  const schema = buildSchema();

  it('rejects @requireUserInWorkspace when no workspace/project args are present', async () => {
    const result = await graphql({
      schema,
      source: 'query { danglingWorkspaceField(note: "x") { id name } }',
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.danglingWorkspaceField).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
    expect(result.errors?.[0].message).toMatch(/workspace or project id is required/i);
  });

  it('rejects outsider project access even when signed in', async () => {
    const result = await graphql({
      schema,
      source: `query { project(projectId: "${projectId}") { id name } }`,
      contextValue: contextForUser(outsiderUserId, [ foreignWorkspaceId ], [ foreignWorkspaceId ]),
    });

    expect(result.data?.project).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
  });

  it('allows member updateAssignee via input.projectId', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        updateAssignee(input: { projectId: "${projectId}", eventId: "e1" }) { id }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.updateAssignee).toEqual({ id: projectId });
  });

  it('rejects outsider businessOperations for a foreign workspace id', async () => {
    const result = await graphql({
      schema,
      source: `query {
        businessOperations(ids: ["${workspaceId}"]) { id workspaceId }
      }`,
      contextValue: contextForUser(outsiderUserId, [ foreignWorkspaceId ], [ foreignWorkspaceId ]),
    });

    expect(result.data?.businessOperations).toBeFalsy();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
  });

  it('allows admin businessOperations for their own workspace ids', async () => {
    const result = await graphql({
      schema,
      source: `query {
        businessOperations(ids: ["${workspaceId}"]) { id workspaceId }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.businessOperations).toEqual([
      {
        id: `op-${workspaceId}`,
        workspaceId,
      },
    ]);
  });

  it('rejects @requireAdmin when workspace/project cannot be determined', async () => {
    const result = await graphql({
      schema,
      source: 'query { danglingAdminField(note: "x") { id name } }',
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.danglingAdminField).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
    expect(result.errors?.[0].message).toMatch(/workspace or project id is required/i);
  });

  it('rejects @requireAdmin toggleRule when input is omitted', async () => {
    const result = await graphql({
      schema,
      source: 'mutation { toggleRule { id } }',
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.toggleRule).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
  });

  it('allows empty businessOperations ids without leaking foreign data', async () => {
    const result = await graphql({
      schema,
      source: 'query { businessOperations(ids: []) { id workspaceId } }',
      contextValue: contextForUser(outsiderUserId, [ foreignWorkspaceId ], [ foreignWorkspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.businessOperations).toEqual([]);
  });

  it('returns ACCESS_TOKEN_EXPIRED_ERROR for expired token on @requireUserInWorkspace project', async () => {
    const context = contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]);

    context.user = {
      accessTokenExpired: true,
    };

    const result = await graphql({
      schema,
      source: `query { project(projectId: "${projectId}") { id name } }`,
      contextValue: context,
    });

    expect(result.data?.project).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe(errorCodes.AUTH_ACCESS_TOKEN_EXPIRED_ERROR);
  });

  it('returns ACCESS_TOKEN_EXPIRED_ERROR for expired token on @requireAdmin updateProject', async () => {
    const context = contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]);

    context.user = {
      accessTokenExpired: true,
    };

    const result = await graphql({
      schema,
      source: `mutation { updateProject(id: "${projectId}", name: "X") { id } }`,
      contextValue: context,
    });

    expect(result.data?.updateProject).toBeFalsy();
    expect(result.errors?.[0].extensions?.code).toBe(errorCodes.AUTH_ACCESS_TOKEN_EXPIRED_ERROR);
  });

  it('returns UNAUTHENTICATED for anonymous caller on @requireUserInWorkspace without locator', async () => {
    const context = contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]);

    context.user = {
      accessTokenExpired: false,
    };

    const result = await graphql({
      schema,
      source: 'query { danglingWorkspaceField(note: "x") { id name } }',
      contextValue: context,
    });

    expect(result.data?.danglingWorkspaceField).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('UNAUTHENTICATED');
  });

  it('returns UNAUTHENTICATED for anonymous caller on @requireAdmin without locator', async () => {
    const context = contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]);

    context.user = {
      accessTokenExpired: false,
    };

    const result = await graphql({
      schema,
      source: 'query { danglingAdminField(note: "x") { id name } }',
      contextValue: context,
    });

    expect(result.data?.danglingAdminField).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('UNAUTHENTICATED');
  });
});
