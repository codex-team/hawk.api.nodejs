import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import allowAnonDirective from '../../src/directives/allowAnon';
import requireUserInWorkspaceDirective from '../../src/directives/requireUserInWorkspace';
import requireAdminDirective from '../../src/directives/requireAdmin';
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
const userId = '5f0000000000000000000003';

/**
 * Builds a minimal schema that mirrors production directive wiring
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
        type Plan {
          id: ID!
          name: String!
        }

        type Project {
          id: ID!
          name: String!
          token: String!
        }

        type Tokens {
          accessToken: String!
        }

        type Query {
          plans: [Plan!]! @allowAnon
          project(projectId: ID!): Project @requireUserInWorkspace(projectArgs: ["projectId"])
        }

        type Mutation {
          resetPassword(email: String!): Boolean! @allowAnon
          login(email: String!, password: String!): Tokens! @allowAnon
          updateProject(id: ID!, name: String!): Project! @requireAdmin(projectArgs: ["id"])
          createWorkspace(name: String!): Project!
        }
      `,
    ],
    resolvers: {
      Query: {
        plans: (): Array<{ id: string; name: string }> => [
          {
            id: 'plan-1',
            name: 'Free',
          },
        ],
        project: (_root: unknown, args: { projectId: string }): {
          id: string;
          name: string;
          token: string;
        } => ({
          id: args.projectId,
          name: 'Secret Project',
          token: 'secret-token',
        }),
      },
      Mutation: {
        resetPassword: (): boolean => true,
        login: (): never => {
          throw new Error('login failed');
        },
        updateProject: (_root: unknown, args: { id: string; name: string }): {
          id: string;
          name: string;
          token: string;
        } => ({
          id: args.id,
          name: args.name,
          token: 'secret-token',
        }),
        createWorkspace: (_root: unknown, args: { name: string }): {
          id: string;
          name: string;
          token: string;
        } => ({
          id: 'ws-new',
          name: args.name,
          token: 'n/a',
        }),
      },
    },
  });

  /**
   * Match production transformer order from src/schema.ts
   */
  schema = requireAdminDirectiveTransformer(schema);
  schema = allowAnonDirectiveTransformer(schema);
  schema = requireUserInWorkspaceDirectiveTransformer(schema);

  return schema;
}

/**
 * Anonymous request context (no user id)
 *
 * @returns resolver context without authentication
 */
function anonContext(): ResolverContextBase {
  return {
    user: {
      accessTokenExpired: false,
    },
    factories: {
      projectsFactory: {
        findById: jest.fn().mockResolvedValue({
          workspaceId: {
            toString: (): string => workspaceId,
          },
        }),
      },
      workspacesFactory: {
        findById: jest.fn().mockResolvedValue({
          getMemberInfo: jest.fn().mockResolvedValue({
            isAdmin: true,
          }),
        }),
      },
    } as unknown as ResolverContextBase['factories'],
  };
}

/**
 * Authenticated member context
 *
 * @returns resolver context with a workspace member user
 */
function authedContext(): ResolverContextBase {
  const context = anonContext();

  context.user.id = userId;

  return context;
}

describe('anonymous access scoping', () => {
  const schema = buildSchema();

  it('rejects anonymous project query without an @allowAnon sibling', async () => {
    const result = await graphql({
      schema,
      source: `query { project(projectId: "${projectId}") { id name token } }`,
      contextValue: anonContext(),
    });

    expect(result.data?.project).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('UNAUTHENTICATED');
  });

  it('rejects anonymous project when requested together with @allowAnon plans', async () => {
    const result = await graphql({
      schema,
      source: `query {
        plans { id }
        project(projectId: "${projectId}") { id name token }
      }`,
      contextValue: anonContext(),
    });

    expect(result.data?.plans).toEqual([
      {
        id: 'plan-1',
      },
    ]);
    expect(result.data?.project).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('UNAUTHENTICATED');
  });

  it('rejects anonymous project when project is listed before plans', async () => {
    const result = await graphql({
      schema,
      source: `query {
        project(projectId: "${projectId}") { id name token }
        plans { id }
      }`,
      contextValue: anonContext(),
    });

    expect(result.data?.plans).toEqual([
      {
        id: 'plan-1',
      },
    ]);
    expect(result.data?.project).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('UNAUTHENTICATED');
  });

  it('rejects protected mutation when mixed with an @allowAnon mutation', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        resetPassword(email: "nobody@example.com")
        updateProject(id: "${projectId}", name: "Pwned") { id name }
      }`,
      contextValue: anonContext(),
    });

    /**
     * Non-null updateProject failure nulls the whole Mutation payload,
     * but the auth error must still be present and the write must not succeed.
     */
    expect(result.data?.updateProject).toBeFalsy();
    expect(result.errors?.some((error) => error.extensions?.code === 'UNAUTHENTICATED')).toBe(true);
    expect(result.errors?.some((error) => error.path?.[0] === 'updateProject')).toBe(true);
  });

  it('rejects createWorkspace when mixed with an @allowAnon mutation', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        resetPassword(email: "nobody@example.com")
        createWorkspace(name: "Anon Workspace") { id name }
      }`,
      contextValue: anonContext(),
    });

    expect(result.data?.createWorkspace).toBeFalsy();
    expect(result.errors?.some((error) => error.extensions?.code === 'UNAUTHENTICATED')).toBe(true);
    expect(result.errors?.some((error) => error.path?.[0] === 'createWorkspace')).toBe(true);
  });

  it('still allows anonymous-only plans queries', async () => {
    const result = await graphql({
      schema,
      source: 'query { plans { id name } }',
      contextValue: anonContext(),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.plans).toEqual([
      {
        id: 'plan-1',
        name: 'Free',
      },
    ]);
  });

  it('allows authenticated project access for workspace members', async () => {
    const result = await graphql({
      schema,
      source: `query {
        plans { id }
        project(projectId: "${projectId}") { id name token }
      }`,
      contextValue: authedContext(),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      plans: [
        {
          id: 'plan-1',
        },
      ],
      project: {
        id: projectId,
        name: 'Secret Project',
        token: 'secret-token',
      },
    });
  });

  it('allows authenticated admin updateProject', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        updateProject(id: "${projectId}", name: "Renamed") { id name }
      }`,
      contextValue: authedContext(),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.updateProject).toEqual({
      id: projectId,
      name: 'Renamed',
    });
  });

  it('throws at schema build time when @allowAnon is on a nested field', () => {
    const nestedSchema = makeExecutableSchema({
      typeDefs: [
        allowAnonDirectiveTypeDefs,
        /* language=GraphQL */
        `
          type Plan {
            id: ID! @allowAnon
            name: String!
          }

          type Query {
            plans: [Plan!]!
          }
        `,
      ],
      resolvers: {
        Query: {
          plans: (): Array<{ id: string; name: string }> => [],
        },
      },
    });

    expect(() => allowAnonDirectiveTransformer(nestedSchema)).toThrow(
      /@allowAnon can only be applied to root operation fields, got Plan\.id/
    );
  });
});
