import axios from 'axios';
import express from 'express';
import '../../src/env-test';
import { appendMCPRoutes } from '../../src/integrations/mcp';
import { createMCPHandler } from '../../src/integrations/mcp/mcp';
import getEventsFactory from '../../src/resolvers/helpers/eventsFactory';
import { enqueueAssigneeNotification } from '../../src/resolvers/helpers/bulkEventUtils';
import { verifyJWT } from '../../src/utils/verifyJWT';
import type { ContextFactories } from '../../src/types/graphql';

const tools: Record<string, (args: any) => Promise<any>> = {};
let createServer: (options: any) => unknown;
const getProjects = jest.fn();

jest.mock('../../src/integrations/mcp/mcp', () => ({
  createMCPHandler: jest.fn()
}));

jest.mock('@modelcontextprotocol/server', () => ({
  McpServer: jest.fn().mockImplementation(() => ({
    registerTool: (name: string, _options: unknown, handler: (args: any) => Promise<any>) => {
      tools[name] = handler;
    },
  })),
  createMcpHandler: (factory: typeof createServer) => {
    createServer = factory;
    return jest.fn();
  },
}));
jest.mock('@modelcontextprotocol/node', () => ({ toNodeHandler: (handler: unknown) => handler }));
jest.mock('../../src/resolvers/helpers/eventsFactory', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../../src/resolvers/helpers/bulkEventUtils', () => ({ enqueueAssigneeNotification: jest.fn() }));
jest.mock('../../src/utils/verifyJWT', () => ({ verifyJWT: jest.fn() }));
jest.mock('../../src/models/projectToWorkspace', () => jest.fn().mockImplementation(() => ({ getProjects })));

const projectId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const eventId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const repetitionId = 'cccccccccccccccccccccccc';
const userId = 'user-1';
const assigneeId = 'user-2';

function data(result: any): any {
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  return result.structuredContent;
}

describe('MCP origin validation', () => {
  const allowedOrigin = process.env.GARAGE_URL;

  afterAll(() => {
    if (allowedOrigin === undefined) {
      delete process.env.GARAGE_URL;
    } else {
      process.env.GARAGE_URL = allowedOrigin;
    }
  });

  test('should reject an unknown origin before calling the MCP handler', async () => {
    process.env.GARAGE_URL = 'https://garage.example.com';

    const handler = jest.fn();
    jest.mocked(createMCPHandler).mockReturnValue(handler);

    const app = express();
    appendMCPRoutes(app, {} as ContextFactories);

    const server = app.listen(0, '127.0.0.1');

    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();

      if (!address || typeof address === 'string') {
        throw new Error('Expected a TCP address');
      }

      const response = await axios.post(
        `http://127.0.0.1:${address.port}/integration/mcp`,
        {},
        {
          headers: { origin: 'https://unknown.example.com' },
          validateStatus: () => true
        }
      );

      expect(response.status).toBe(403);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  })
});

describe('MCP tools', () => {
  const event = { _id: eventId, payload: { message: 'failure', backtrace: [] } };
  const workspace = {
    name: 'Workspace',
    getMemberInfo: jest.fn(),
    getMembers: jest.fn(),
  };
  const project = { _id: projectId, name: 'Project', workspaceId: 'workspace-1' };
  const assignee = { _id: assigneeId, name: 'Assignee', email: 'user@example.com' };
  const factories = {
    projectsFactory: { findById: jest.fn() },
    workspacesFactory: { findById: jest.fn() },
    usersFactory: { findById: jest.fn(), findManyByIds: jest.fn() },
  };
  const events = {
    findById: jest.fn(),
    getEventRepetition: jest.fn(),
    findDailyEventsPortion: jest.fn(),
    updateAssignee: jest.fn(),
    bulkSetEventMarks: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    [getProjects, ...Object.values(events), ...Object.values(workspace).filter(jest.isMockFunction),
      ...Object.values(factories).flatMap((factory) => Object.values(factory))].forEach((mock) => mock.mockReset());
    Object.keys(tools).forEach((name) => delete tools[name]);
    (verifyJWT as jest.Mock).mockReturnValue({ userId });
    (getEventsFactory as jest.Mock).mockReturnValue(events);
    factories.projectsFactory.findById.mockResolvedValue(project);
    factories.workspacesFactory.findById.mockResolvedValue(workspace);
    factories.usersFactory.findById.mockImplementation(async (id) => id === assigneeId ? assignee : {
      getWorkspacesIds: async () => ['workspace-1'],
      workspaces: { 'workspace-1': {} },
    });
    workspace.getMemberInfo.mockResolvedValue({});
    events.findById.mockResolvedValue(event);
    createMCPHandler(factories as unknown as ContextFactories);
    createServer({ requestInfo: { headers: new Headers({ authorization: 'Bearer token' }) } });
  });

  it('registers all supported tools', () => {
    expect(Object.keys(tools).sort()).toEqual([
      'assign_user_to_event', 'get_event_details', 'get_event_details_by_url', 'get_project_overview',
      'list_project_workspace_users', 'list_projects', 'update_event_status',
    ]);
  });

  it('lists projects in accessible workspaces', async () => {
    getProjects.mockResolvedValue([{ _id: projectId, name: 'Project' }]);
    expect(data(await tools.list_projects({}))).toEqual({ projects: [{
      id: projectId, name: 'Project', workspaceId: 'workspace-1', workspaceName: 'Workspace',
    }] });
    workspace.getMemberInfo.mockResolvedValue(null);
    expect(data(await tools.list_projects({}))).toEqual({ projects: [] });
  });

  it('returns event details and selects occurrences from event URLs', async () => {
    expect(data(await tools.get_event_details({ projectId, eventId }))).toEqual({ event, projectId });
    events.getEventRepetition.mockResolvedValue(event);
    expect(data(await tools.get_event_details_by_url({
      eventUrl: `https://hawk.so/project/${projectId}/event/${eventId}/${repetitionId}/overview`,
    }))).toEqual({ event, projectId, originalEventId: eventId });
    expect(events.getEventRepetition).toHaveBeenCalledWith(repetitionId, eventId);
    expect(await tools.get_event_details_by_url({ eventUrl: 'https://hawk.so/invalid' })).toMatchObject({ isError: true });
  });

  it('lists workspace users and summarizes unresolved events', async () => {
    workspace.getMembers.mockResolvedValue([{ userId: assigneeId }, { email: 'pending@example.com' }]);
    factories.usersFactory.findManyByIds.mockResolvedValue([assignee]);
    expect(data(await tools.list_project_workspace_users({ projectId }))).toEqual({
      workspaceId: 'workspace-1', users: [{ id: assigneeId, name: assignee.name, email: assignee.email }],
    });
    expect(factories.usersFactory.findManyByIds).toHaveBeenCalledWith([assigneeId]);
    events.findDailyEventsPortion.mockResolvedValue({ dailyEvents: [{ event, count: 2, lastRepetitionTime: 'today' }], nextCursor: null });
    expect(data(await tools.get_project_overview({ projectId, limit: 10 }))).toEqual({
      project: { id: projectId, name: 'Project', workspaceId: 'workspace-1' },
      recentUnresolvedEvents: [{ event, count: 2, lastSeenAt: 'today' }], hasMore: false,
    });
    expect(events.findDailyEventsPortion).toHaveBeenCalledWith(10, null, 'BY_DATE', { resolved: false }, '', undefined, undefined);
  });

  it('assigns events to workspace members and only notifies on changes', async () => {
    events.updateAssignee.mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    expect(data(await tools.assign_user_to_event({ projectId, eventId, assigneeId }))).toEqual({ success: true, projectId, eventId, assigneeId });
    expect(enqueueAssigneeNotification).toHaveBeenCalledWith({ assigneeData: assignee, assigneeId, projectId, whoAssignedId: userId, eventId });
    (enqueueAssigneeNotification as jest.Mock).mockClear();
    events.updateAssignee.mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 0 });
    await tools.assign_user_to_event({ projectId, eventId, assigneeId });
    expect(enqueueAssigneeNotification).not.toHaveBeenCalled();
    workspace.getMemberInfo.mockImplementation(async (id) => id === userId ? {} : null);
    expect(await tools.assign_user_to_event({ projectId, eventId, assigneeId })).toMatchObject({ isError: true });
    expect(events.updateAssignee).toHaveBeenCalledTimes(2);
  });

  it('updates event marks and rejects missing events', async () => {
    events.bulkSetEventMarks.mockResolvedValue({ acknowledged: true });
    expect(data(await tools.update_event_status({ projectId, eventId, status: 'resolved', enabled: true })))
      .toEqual({ success: true, eventId, status: 'resolved', enabled: true });
    expect(events.bulkSetEventMarks).toHaveBeenCalledWith([eventId], 'resolved', true);
    events.findById.mockResolvedValue(null);
    expect(await tools.update_event_status({ projectId, eventId, status: 'resolved', enabled: true })).toMatchObject({ isError: true });
    expect(events.bulkSetEventMarks).toHaveBeenCalledTimes(1);
  });

  it('denies project access before reading or changing events', async () => {
    workspace.getMemberInfo.mockResolvedValue(null);
    for (const name of ['get_event_details', 'get_event_details_by_url', 'get_project_overview', 'list_project_workspace_users', 'assign_user_to_event', 'update_event_status']) {
      const result = await tools[name]({ projectId, eventId, assigneeId, status: 'resolved', enabled: true, limit: 10,
        eventUrl: `https://hawk.so/project/${projectId}/event/${eventId}` });
      expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Project not found or access denied' }] });
    }
    expect(getEventsFactory).not.toHaveBeenCalled();
  });

  it('rejects calls without an authenticated user', async () => {
    (verifyJWT as jest.Mock).mockReturnValue(null);
    expect(await tools.list_projects({})).toMatchObject({ isError: true });
    expect(factories.usersFactory.findById).not.toHaveBeenCalled();
  });
});


