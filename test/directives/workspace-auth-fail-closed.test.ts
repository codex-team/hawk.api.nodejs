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
const foreignProjectId = '5f0000000000000000000097';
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
          project(projectId: ID!): Project @requireUserInWorkspace(projectArg: "projectId")
          """
          Optional locator arg that may be omitted at runtime
          """
          danglingWorkspaceField(projectId: ID, note: String): Project @requireUserInWorkspace(projectArg: "projectId")
          businessOperations(ids: [ID!] = []): [BusinessOperation!]! @requireAdmin(workspaceIdListArg: "ids")
          danglingAdminField(projectId: ID, note: String): Project @requireAdmin(projectArg: "projectId")
          """
          Two locators: both workspaceId and input.projectId must pass
          """
          mixedMembership(
            workspaceId: ID!
            input: MixedProjectInput!
          ): Project @requireUserInWorkspace(
            workspaceArg: "workspaceId"
            projectArg: "input.projectId"
          )
          """
          Two optional locators: omitting either must fail closed
          """
          optionalMixedMembership(
            workspaceId: ID
            projectId: ID
          ): Project @requireUserInWorkspace(
            workspaceArg: "workspaceId"
            projectArg: "projectId"
          )
        }

        type Mutation {
          updateAssignee(input: UpdateAssigneeInput!): Project! @requireUserInWorkspace(projectArg: "input.projectId")
          updateLastProjectVisit(projectId: ID!): Boolean! @requireUserInWorkspace(projectArg: "projectId")
          updateProject(id: ID!, name: String!): Project! @requireAdmin(projectArg: "id")
          toggleRule(input: RulePointer): Project @requireAdmin(projectArg: "input.projectId")
          """
          Two locators: admin of workspaceId alone must not unlock input.projectId
          """
          mixedAdminAccess(
            workspaceId: ID!
            input: MixedProjectInput!
          ): Project! @requireAdmin(
            workspaceArg: "workspaceId"
            projectArg: "input.projectId"
          )
          """
          Two optional locators: omitting either must fail closed
          """
          optionalMixedAdminAccess(
            workspaceId: ID
            projectId: ID
          ): Project! @requireAdmin(
            workspaceArg: "workspaceId"
            projectArg: "projectId"
          )
        }

        input UpdateAssigneeInput {
          projectId: ID!
          eventId: ID!
        }

        input RulePointer {
          projectId: ID!
          ruleId: ID!
        }

        input MixedProjectInput {
          projectId: ID!
        }
      `,
    ],
    resolvers: {
      Query: {
        project: (_root: unknown, args: { projectId: string }): {
          id: string;
          name: string;
        } => ({
          id: args.projectId,
          name: 'Secret Project',
        }),
        danglingWorkspaceField: (): {
          id: string;
          name: string;
        } => ({
          id: 'should-not-resolve',
          name: 'leak',
        }),
        businessOperations: (_root: unknown, args: { ids: string[] }): Array<{
          id: string;
          workspaceId: string;
        }> => args.ids.map((id: string) => ({
          id: `op-${id}`,
          workspaceId: id,
        })),
        danglingAdminField: (): {
          id: string;
          name: string;
        } => ({
          id: 'should-not-resolve',
          name: 'leak',
        }),
        mixedMembership: (_root: unknown, args: {
          workspaceId: string;
          input: { projectId: string };
        }): {
          id: string;
          name: string;
        } => ({
          id: args.input.projectId,
          name: args.workspaceId,
        }),
        optionalMixedMembership: (_root: unknown, args: {
          workspaceId?: string;
          projectId?: string;
        }): {
          id: string;
          name: string;
        } => ({
          id: args.projectId || 'missing',
          name: args.workspaceId || 'missing',
        }),
      },
      Mutation: {
        updateAssignee: (_root: unknown, args: {
          input: { projectId: string };
        }): {
          id: string;
          name: string;
        } => ({
          id: args.input.projectId,
          name: 'assigned',
        }),
        updateLastProjectVisit: (): boolean => true,
        updateProject: (_root: unknown, args: {
          id: string;
          name: string;
        }): {
          id: string;
          name: string;
        } => ({
          id: args.id,
          name: args.name,
        }),
        toggleRule: (_root: unknown, args: {
          input: { projectId: string };
        }): {
          id: string;
          name: string;
        } => ({
          id: args.input.projectId,
          name: 'toggled',
        }),
        mixedAdminAccess: (_root: unknown, args: {
          workspaceId: string;
          input: { projectId: string };
        }): {
          id: string;
          name: string;
        } => ({
          id: args.input.projectId,
          name: args.workspaceId,
        }),
        optionalMixedAdminAccess: (_root: unknown, args: {
          workspaceId?: string;
          projectId?: string;
        }): {
          id: string;
          name: string;
        } => ({
          id: args.projectId || 'missing',
          name: args.workspaceId || 'missing',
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
          if (id === projectId) {
            return {
              workspaceId: {
                toString: (): string => workspaceId,
              },
            };
          }

          if (id === foreignProjectId) {
            return {
              workspaceId: {
                toString: (): string => foreignWorkspaceId,
              },
            };
          }

          return null;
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

  it('rejects @requireUserInWorkspace when configured locator value is missing', async () => {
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
    expect(result.data?.updateAssignee).toEqual({
      id: projectId,
    });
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

  it('rejects @requireAdmin when configured locator value is missing', async () => {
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

  it('returns UNAUTHENTICATED for anonymous caller on @requireUserInWorkspace without locator value', async () => {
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

  it('returns UNAUTHENTICATED for anonymous caller on @requireAdmin without locator value', async () => {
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

  it('rejects @requireUserInWorkspace when one of two locators is foreign', async () => {
    const result = await graphql({
      schema,
      source: `query {
        mixedMembership(
          workspaceId: "${workspaceId}"
          input: { projectId: "${foreignProjectId}" }
        ) { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.mixedMembership).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
  });

  it('allows @requireUserInWorkspace when both locators belong to the member', async () => {
    const result = await graphql({
      schema,
      source: `query {
        mixedMembership(
          workspaceId: "${workspaceId}"
          input: { projectId: "${projectId}" }
        ) { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.mixedMembership).toEqual({
      id: projectId,
      name: workspaceId,
    });
  });

  it('rejects @requireUserInWorkspace when one of two configured locators is omitted', async () => {
    const result = await graphql({
      schema,
      source: `query {
        optionalMixedMembership(workspaceId: "${workspaceId}") { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.optionalMixedMembership).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
    expect(result.errors?.[0].message).toMatch(/workspace or project id is required/i);
  });

  it('allows @requireUserInWorkspace when both optional locators are present and valid', async () => {
    const result = await graphql({
      schema,
      source: `query {
        optionalMixedMembership(
          workspaceId: "${workspaceId}"
          projectId: "${projectId}"
        ) { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.optionalMixedMembership).toEqual({
      id: projectId,
      name: workspaceId,
    });
  });

  it('rejects @requireUserInWorkspace when both optional locators are present but one is foreign', async () => {
    const result = await graphql({
      schema,
      source: `query {
        optionalMixedMembership(
          workspaceId: "${workspaceId}"
          projectId: "${foreignProjectId}"
        ) { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.optionalMixedMembership).toBeNull();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
  });

  it('rejects @requireAdmin when one of two locators is foreign', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        mixedAdminAccess(
          workspaceId: "${workspaceId}"
          input: { projectId: "${foreignProjectId}" }
        ) { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.mixedAdminAccess).toBeFalsy();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
  });

  it('allows @requireAdmin when both locators belong to the admin', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        mixedAdminAccess(
          workspaceId: "${workspaceId}"
          input: { projectId: "${projectId}" }
        ) { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.mixedAdminAccess).toEqual({
      id: projectId,
      name: workspaceId,
    });
  });

  it('rejects @requireAdmin when one of two configured locators is omitted', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        optionalMixedAdminAccess(workspaceId: "${workspaceId}") { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.optionalMixedAdminAccess).toBeFalsy();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
    expect(result.errors?.[0].message).toMatch(/workspace or project id is required/i);
  });

  it('allows @requireAdmin when both optional locators are present and valid', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        optionalMixedAdminAccess(
          workspaceId: "${workspaceId}"
          projectId: "${projectId}"
        ) { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.optionalMixedAdminAccess).toEqual({
      id: projectId,
      name: workspaceId,
    });
  });

  it('rejects @requireAdmin when both optional locators are present but one is foreign', async () => {
    const result = await graphql({
      schema,
      source: `mutation {
        optionalMixedAdminAccess(
          workspaceId: "${workspaceId}"
          projectId: "${foreignProjectId}"
        ) { id name }
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ], [ workspaceId ]),
    });

    expect(result.data?.optionalMixedAdminAccess).toBeFalsy();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
  });
  it('throws at schema build time when @requireAdmin has no locator config', () => {
    const bareSchema = makeExecutableSchema({
      typeDefs: [
        requireAdminDirectiveTypeDefs,
        /* language=GraphQL */
        `
          type Project { id: ID! }
          type Query {
            dangling: Project @requireAdmin
          }
        `,
      ],
      resolvers: {
        Query: {
          dangling: (): { id: string } => ({
            id: 'x',
          }),
        },
      },
    });

    expect(() => requireAdminDirectiveTransformer(bareSchema)).toThrow(
      /@requireAdmin on Query\.dangling requires workspaceArg, projectArg, or workspaceIdListArg/
    );
  });

  it('throws at schema build time when @requireUserInWorkspace has no locator config', () => {
    const bareSchema = makeExecutableSchema({
      typeDefs: [
        requireUserInWorkspaceDirectiveTypeDefs,
        /* language=GraphQL */
        `
          type Project { id: ID! }
          type Query {
            dangling: Project @requireUserInWorkspace
          }
        `,
      ],
      resolvers: {
        Query: {
          dangling: (): { id: string } => ({
            id: 'x',
          }),
        },
      },
    });

    expect(() => requireUserInWorkspaceDirectiveTransformer(bareSchema)).toThrow(
      /@requireUserInWorkspace on Query\.dangling requires workspaceArg, projectArg, or workspaceIdListArg/
    );
  });

  it('throws at schema build time when a top-level locator arg path is a typo', () => {
    const typoSchema = makeExecutableSchema({
      typeDefs: [
        requireAdminDirectiveTypeDefs,
        /* language=GraphQL */
        `
          type Project { id: ID! }
          type Mutation {
            updateProject(id: ID!, name: String!): Project! @requireAdmin(projectArg: "projectId")
          }
        `,
      ],
      resolvers: {
        Mutation: {
          updateProject: (): { id: string } => ({
            id: 'x',
          }),
        },
      },
    });

    expect(() => requireAdminDirectiveTransformer(typoSchema)).toThrow(
      /@requireAdmin on Mutation\.updateProject: argument path "projectId" does not exist \(missing argument "projectId"\)/
    );
  });

  it('throws at schema build time when a nested locator path has a typo', () => {
    const typoSchema = makeExecutableSchema({
      typeDefs: [
        requireUserInWorkspaceDirectiveTypeDefs,
        /* language=GraphQL */
        `
          type Project { id: ID! }
          input UpdateAssigneeInput {
            projectId: ID!
            eventId: ID!
          }
          type Mutation {
            updateAssignee(input: UpdateAssigneeInput!): Project!
              @requireUserInWorkspace(projectArg: "input.projectID")
          }
        `,
      ],
      resolvers: {
        Mutation: {
          updateAssignee: (): { id: string } => ({
            id: 'x',
          }),
        },
      },
    });

    expect(() => requireUserInWorkspaceDirectiveTransformer(typoSchema)).toThrow(
      /@requireUserInWorkspace on Mutation\.updateAssignee: argument path "input\.projectID" does not exist \(missing field "projectID" on input type "UpdateAssigneeInput"\)/
    );
  });

  it('throws at schema build time when a locator path goes through a non-input scalar', () => {
    const badPathSchema = makeExecutableSchema({
      typeDefs: [
        requireAdminDirectiveTypeDefs,
        /* language=GraphQL */
        `
          type Project { id: ID! }
          type Mutation {
            updateProject(id: ID!, name: String!): Project!
              @requireAdmin(projectArg: "id.nested")
          }
        `,
      ],
      resolvers: {
        Mutation: {
          updateProject: (): { id: string } => ({
            id: 'x',
          }),
        },
      },
    });

    expect(() => requireAdminDirectiveTransformer(badPathSchema)).toThrow(
      /@requireAdmin on Mutation\.updateProject: argument path "id\.nested" is invalid \("id" is type "ID", not an input object\)/
    );
  });

  it('throws at schema build time when a locator leaf type is wrong', () => {
    const wrongLeafSchema = makeExecutableSchema({
      typeDefs: [
        requireAdminDirectiveTypeDefs,
        /* language=GraphQL */
        `
          type Project { id: ID! }
          type Mutation {
            updateProject(id: ID!, enabled: Boolean!): Project!
              @requireAdmin(projectArg: "enabled")
          }
        `,
      ],
      resolvers: {
        Mutation: {
          updateProject: (): { id: string } => ({
            id: 'x',
          }),
        },
      },
    });

    expect(() => requireAdminDirectiveTransformer(wrongLeafSchema)).toThrow(
      /@requireAdmin on Mutation\.updateProject: argument path "enabled" must be ID or String/
    );
  });

  it('throws at schema build time when workspaceIdListArg is not a list', () => {
    const wrongListSchema = makeExecutableSchema({
      typeDefs: [
        requireAdminDirectiveTypeDefs,
        /* language=GraphQL */
        `
          type Project { id: ID! }
          type Query {
            businessOperations(ids: ID!): [Project!]! @requireAdmin(workspaceIdListArg: "ids")
          }
        `,
      ],
      resolvers: {
        Query: {
          businessOperations: (): Array<{ id: string }> => [],
        },
      },
    });

    expect(() => requireAdminDirectiveTransformer(wrongListSchema)).toThrow(
      /@requireAdmin on Query\.businessOperations: argument path "ids" must be a list of ID or String/
    );
  });
});
