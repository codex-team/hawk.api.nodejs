import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import getEventsFactory from '../../resolvers/helpers/eventsFactory';
import { verifyJWT } from '../../utils/verifyJWT';

import type { OAuthJWTData } from '../../oauth/types';
import type { ContextFactories } from '../../types/graphql';
import type { NodeMcpRequestHandler } from '@modelcontextprotocol/node';
import type { Secret } from 'jsonwebtoken';
import type { Event, EventsFactoryInterface } from '../../services/types';
import type { ProjectDBScheme } from '@hawk.so/types';

// This legacy model is JavaScript and owns its MongoDB connection internally.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ProjectToWorkspace = require('../../models/projectToWorkspace');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { limitBacktraceForDailyEventsList } = require('../../utils/eventPayloadLimits');

function getAuthenticatedUserId(authorizationHeader: string | null | undefined): string {
  const token = authorizationHeader?.slice(7);

  if (!token) {
    throw new Error('A valid bearer token is required');
  }

  const tokenSecret = process.env.JWT_OAUTH_SECRET_ACCESS_TOKEN as Secret;
  const tokenData = verifyJWT<OAuthJWTData>(token, tokenSecret);
  const userId = tokenData?.userId;

  if (!userId) {
    throw new Error('A valid authenticated user is required');
  }

  return userId;
}

async function getAccessibleProject(
  factories: ContextFactories,
  userId: string,
  projectId: string
) {
  const project = await factories.projectsFactory.findById(projectId);

  if (!project) {
    throw new Error('Project not found or access denied');
  }

  const workspace = await factories.workspacesFactory.findById(project.workspaceId.toString());
  const member = workspace && await workspace.getMemberInfo(userId);

  if (!workspace || !member) {
    throw new Error('Project not found or access denied');
  }

  return {
    project,
    workspace,
  };
}

function sanitazeEvent(event: Event): Event {
  return {
    _id: event._id,
    payload: {
      ...event.payload,
      backtrace: limitBacktraceForDailyEventsList(event.payload.backtrace),
    },
  };
};

function successResult(data: unknown) {
  return {
    content: [ {
      type: 'text' as const,
      text: JSON.stringify(data),
    } ],
    structuredContent: data as Record<string, unknown>,
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : 'Request failed';

  return {
    content: [ {
      type: 'text' as const,
      text: message,
    } ],
    isError: true,
  };
}

/**
 * Creates MCP server
 *
 * @param factories - context factories for database access
 * @returns configured MCP server
 */
const createMCPServer = (factories: ContextFactories, authorizationHeader?: string) => {
  const server = new McpServer({
    name: 'Hawk API',
    version: '1.0.0',
    description: 'Tools for inspecting and managing Hawk projects and events',
  });

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'List projects in workspaces that the authenticated user belongs to.',
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async (_args) => {
      try {
        const userId = getAuthenticatedUserId(authorizationHeader);
        const user = await factories.usersFactory.findById(userId);

        if (!user) {
          throw new Error('User not found');
        }

        const workspaceIds = await user.getWorkspacesIds(Object.keys(user.workspaces || {}));
        const projects = await Promise.all(workspaceIds.map(async (workspaceId) => {
          const workspace = await factories.workspacesFactory.findById(workspaceId);

          if (!workspace || !await workspace.getMemberInfo(userId)) {
            return [];
          }

          const links: ProjectDBScheme[] = await new ProjectToWorkspace(workspaceId).getProjects();

          return links.map((project) => ({
            id: project._id.toString(),
            name: project.name,
            workspaceId: workspaceId,
            workspaceName: workspace.name,
          }));
        }));

        return successResult({ projects: projects.flat() });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    'get_event_details',
    {
      title: 'Get event details',
      description: 'Get a summary and diagnostic payload for one event in an accessible project.',
      inputSchema: z.object({
        projectId: z.string().describe('Project containing the event'),
        eventId: z.string().describe('Event ID'),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ projectId, eventId }) => {
      try {
        const userId = getAuthenticatedUserId(authorizationHeader);

        await getAccessibleProject(factories, userId, projectId);
        const eventsFactory: EventsFactoryInterface = await getEventsFactory({
          factories,
          user: {
            id: userId,
            accessTokenExpired: false,
          },
        }, projectId);
        const event = await eventsFactory.findById(eventId);

        if (!event) {
          throw new Error('Event not found');
        }

        return successResult({
          event: sanitazeEvent(event),
          projectId,
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    'get_event_repetitions',
    {
      title: 'Get event repetitions',
      description: 'Get a page of occurrences for an event in an accessible project.',
      inputSchema: z.object({
        projectId: z.string().describe('Project containing the event'),
        eventId: z.string().describe('Original event ID'),
        limit: z.number().int()
          .min(1)
          .max(50)
          .default(20),
        cursor: z.number().optional()
          .describe('Cursor returned by the previous page'),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ projectId, eventId, limit, cursor }) => {
      try {
        const userId = getAuthenticatedUserId(authorizationHeader);

        await getAccessibleProject(factories, userId, projectId);
        const eventsFactory: EventsFactoryInterface = await getEventsFactory({
          factories,
          user: {
            id: userId,
            accessTokenExpired: false,
          },
        }, projectId);
        const portion = await eventsFactory.getEventRepetitions(eventId, limit, cursor || null);

        return successResult({
          repetitions: portion.repetitions.map((event) => ({
            id: event.originalEventId,
            timestamp: event.originalTimestamp,
          })),
          nextCursor: portion.nextCursor?.toString(),
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    'get_project_overview',
    {
      title: 'Get project overview',
      description: 'Get project details and the most recent unresolved event groups.',
      inputSchema: z.object({
        projectId: z.string().describe('Project ID'),
        limit: z.number().int()
          .min(1)
          .max(50)
          .default(10),
      }),
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async ({ projectId, limit }) => {
      try {
        const userId = getAuthenticatedUserId(authorizationHeader);
        const { project } = await getAccessibleProject(factories, userId, projectId);
        const eventsFactory: EventsFactoryInterface = await getEventsFactory({
          factories,
          user: {
            id: userId,
            accessTokenExpired: false,
          },
        }, projectId);
        const portion = await eventsFactory.findDailyEventsPortion(limit, null, 'BY_DATE', { resolved: false }, '', undefined, undefined);

        return successResult({
          project: {
            id: project._id.toString(),
            name: project.name,
            workspaceId: project.workspaceId.toString(),
          },
          recentUnresolvedEvents: portion.dailyEvents.map((dailyEvent) => ({
            event: sanitazeEvent(dailyEvent.event as any as Event),
            count: dailyEvent.count,
            lastSeenAt: dailyEvent.lastRepetitionTime,
          })),
          hasMore: portion.nextCursor !== null,
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    'update_event_status',
    {
      title: 'Update event status',
      description: 'Set or clear an event status mark in an accessible project.',
      inputSchema: z.object({
        projectId: z.string().describe('Project containing the event'),
        eventId: z.string().describe('Event ID'),
        status: z.enum(['resolved', 'ignored', 'starred']).describe('Status mark to change'),
        enabled: z.boolean().describe('True to set the mark, false to clear it'),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ projectId, eventId, status, enabled }) => {
      try {
        const userId = getAuthenticatedUserId(authorizationHeader);

        await getAccessibleProject(factories, userId, projectId);
        const eventsFactory: EventsFactoryInterface = getEventsFactory({
          factories,
          user: {
            id: userId,
            accessTokenExpired: false,
          },
        }, projectId);

        if (!await eventsFactory.findById(eventId)) {
          throw new Error('Event not found');
        }

        const result = await eventsFactory.bulkSetEventMarks([ eventId ], status, enabled);

        return successResult({
          success: result.acknowledged,
          eventId,
          status,
          enabled,
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  return server;
};

/**
 * Creates MCP request handler
 *
 * @param factories - context factories for database access
 * @returns MCP RequestHandler
 */
export function createMCPHandler(factories: ContextFactories): NodeMcpRequestHandler {
  const handler = createMcpHandler(({ requestInfo }) => {
    const authorizationHeader = requestInfo?.headers.get('authorization') || undefined;

    return createMCPServer(factories, authorizationHeader);
  });

  return toNodeHandler(handler);
};
