import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import allowAnonDirective from '../../src/directives/allowAnon';
import requireUserInWorkspaceDirective from '../../src/directives/requireUserInWorkspace';
import type { ResolverContextBase } from '../../src/types/graphql';

const { allowAnonDirectiveTypeDefs, allowAnonDirectiveTransformer } = allowAnonDirective();
const {
  requireUserInWorkspaceDirectiveTypeDefs,
  requireUserInWorkspaceDirectiveTransformer,
} = requireUserInWorkspaceDirective();

const projectId = '5f0000000000000000000001';
const foreignProjectId = '5f0000000000000000000097';
const workspaceId = '5f0000000000000000000002';
const foreignWorkspaceId = '5f0000000000000000000098';
const eventId = '5f00000000000000000000aa';
const memberUserId = '5f0000000000000000000003';
const outsiderUserId = '5f0000000000000000000099';

/**
 * Mutable in-memory event used to assert writes only happen for members
 */
type SeedEvent = {
  visitedBy: string[];
  marks: Record<string, number>;
};

/**
 * Builds schema mirroring visitEvent / toggleEventMark auth wiring
 *
 * @param event - mutable event document under test
 * @returns executable GraphQL schema with auth directives applied
 */
function buildSchema(event: SeedEvent): ReturnType<typeof makeExecutableSchema> {
  let schema = makeExecutableSchema({
    typeDefs: [
      allowAnonDirectiveTypeDefs,
      requireUserInWorkspaceDirectiveTypeDefs,
      /* language=GraphQL */
      `
        enum EventMark {
          resolved
          starred
          ignored
        }

        type Query {
          _empty: Boolean
        }

        type Mutation {
          visitEvent(projectId: ID!, eventId: ID!): Boolean!
            @requireUserInWorkspace(projectArg: "projectId")
          toggleEventMark(project: ID!, eventId: ID!, mark: EventMark!): Boolean!
            @requireUserInWorkspace(projectArg: "project")
        }
      `,
    ],
    resolvers: {
      Query: {
        _empty: (): boolean => false,
      },
      Mutation: {
        visitEvent: (_root: unknown, args: {
          projectId: string;
          eventId: string;
        }, context: ResolverContextBase): boolean => {
          if (args.eventId !== eventId) {
            throw new Error(`Event not found for eventId: ${args.eventId}`);
          }

          if (context.user?.id && !event.visitedBy.includes(context.user.id)) {
            event.visitedBy.push(context.user.id);
          }

          return true;
        },
        toggleEventMark: (_root: unknown, args: {
          project: string;
          eventId: string;
          mark: string;
        }): boolean => {
          if (args.eventId !== eventId) {
            throw new Error(`Event not found for eventId: ${args.eventId}`);
          }

          if (event.marks[args.mark]) {
            delete event.marks[args.mark];
          } else {
            event.marks[args.mark] = Math.floor(Date.now() / 1000);
          }

          return true;
        },
      },
    },
  });

  schema = allowAnonDirectiveTransformer(schema);
  schema = requireUserInWorkspaceDirectiveTransformer(schema);

  return schema;
}

/**
 * Build context for a signed-in user with membership limited to one workspace
 *
 * @param userId - authenticated user id
 * @param memberOf - workspace ids where getMemberInfo returns a membership
 * @returns resolver context
 */
function contextForUser(userId: string, memberOf: string[]): ResolverContextBase {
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
          if (!memberOf.includes(id)) {
            return {
              getMemberInfo: jest.fn().mockResolvedValue(null),
            };
          }

          return {
            getMemberInfo: jest.fn().mockResolvedValue({
              isAdmin: true,
            }),
          };
        }),
      },
    } as unknown as ResolverContextBase['factories'],
  };
}

describe('visitEvent / toggleEventMark workspace membership', () => {
  it('rejects outsider visitEvent with FORBIDDEN and leaves the event unchanged', async () => {
    const event: SeedEvent = {
      visitedBy: [],
      marks: {},
    };
    const schema = buildSchema(event);

    const result = await graphql({
      schema,
      source: `mutation {
        visitEvent(projectId: "${projectId}", eventId: "${eventId}")
      }`,
      contextValue: contextForUser(outsiderUserId, [ foreignWorkspaceId ]),
    });

    expect(result.data?.visitEvent).toBeFalsy();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
    expect(event.visitedBy).toEqual([]);
  });

  it('allows member visitEvent and records the visit', async () => {
    const event: SeedEvent = {
      visitedBy: [],
      marks: {},
    };
    const schema = buildSchema(event);

    const result = await graphql({
      schema,
      source: `mutation {
        visitEvent(projectId: "${projectId}", eventId: "${eventId}")
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.visitEvent).toBe(true);
    expect(event.visitedBy).toEqual([ memberUserId ]);
  });

  it('rejects outsider toggleEventMark with FORBIDDEN and leaves marks unchanged', async () => {
    const event: SeedEvent = {
      visitedBy: [],
      marks: {},
    };
    const schema = buildSchema(event);

    const result = await graphql({
      schema,
      source: `mutation {
        toggleEventMark(project: "${projectId}", eventId: "${eventId}", mark: starred)
      }`,
      contextValue: contextForUser(outsiderUserId, [ foreignWorkspaceId ]),
    });

    expect(result.data?.toggleEventMark).toBeFalsy();
    expect(result.errors?.[0].extensions?.code).toBe('FORBIDDEN');
    expect(event.marks).toEqual({});
  });

  it('allows member toggleEventMark and updates marks', async () => {
    const event: SeedEvent = {
      visitedBy: [],
      marks: {},
    };
    const schema = buildSchema(event);

    const result = await graphql({
      schema,
      source: `mutation {
        toggleEventMark(project: "${projectId}", eventId: "${eventId}", mark: starred)
      }`,
      contextValue: contextForUser(memberUserId, [ workspaceId ]),
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.toggleEventMark).toBe(true);
    expect(event.marks.starred).toEqual(expect.any(Number));
  });
});
