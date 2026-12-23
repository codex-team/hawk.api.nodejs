/**
 * @jest-environment @shelf/jest-mongodb/lib/environment
 */
import '../../src/env-test';
import { graphql } from 'graphql';
import { Db, Document, MongoClient, ObjectId } from 'mongodb';
import schema from '../../src/schema';
import HawkCatcher from '@hawk.so/nodejs';
import { publish } from '../../src/rabbitmq';
import { ProjectDBScheme, ProjectTaskManagerConfig } from '@hawk.so/types';
import { ResolverContextWithUser } from '../../src/types/graphql';
import { ApolloError, UserInputError } from 'apollo-server-express';
import { deleteInstallationMock, GitHubService } from '../__mocks__/github-service';
// @ts-expect-error - CommonJS module, TypeScript can't infer types properly
import projectResolverModule from '../../src/resolvers/project';

jest.mock('../../src/integrations/github/service', () => require('../__mocks__/github-service'));

jest.mock('../../src/mongo', () => ({
  databases: {
    events: {
      createCollection: jest.fn(),
    },
  },
}));

jest.mock('@hawk.so/nodejs', () => ({ send: jest.fn() }));

jest.mock('../../src/services/askAi', () => ({}));
jest.mock('../../src/redisHelper', () => ({ __esModule: true, default: { getInstance: () => ({}) } }));

jest.mock('../../src/rabbitmq', () => ({
  ...jest.requireActual('../../src/rabbitmq'),
  publish: jest.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const mongoMock = require('../../src/mongo');

declare const __MONGO_URI__: string;

let client: MongoClient;

beforeAll(async () => {
  client = await new MongoClient(__MONGO_URI__).connect();
});

afterAll(async () => {
  await client?.close();
});

/**
 * Type assertion for CommonJS module
 */
const projectResolver = projectResolverModule as {
  Mutation: {
    disconnectTaskManager: (...args: unknown[]) => Promise<unknown>;
    updateTaskManagerSettings: (...args: unknown[]) => Promise<unknown>;
    createProject: (...args: unknown[]) => Promise<unknown>;
  };
  Query: {
    project: (...args: unknown[]) => Promise<unknown>;
  };
};

// Set environment variables for test
process.env.JWT_SECRET_ACCESS_TOKEN = 'belarus';
process.env.JWT_SECRET_REFRESH_TOKEN = 'abacaba';
process.env.JWT_SECRET_PROJECT_TOKEN = 'qwerty';

/**
 * Demo workspace ID (projects in this workspace cannot be updated)
 */
const DEMO_WORKSPACE_ID = '6213b6a01e6281087467cc7a';

/**
 * Creates mock project with optional taskManager configuration
 */
function createMockProject(options: {
  projectId?: string;
  workspaceId?: string;
  taskManager?: ProjectTaskManagerConfig | null;
}): Partial<ProjectDBScheme> & {
  _id: ObjectId;
  workspaceId: ObjectId;
  updateProject: jest.Mock;
  taskManager?: ProjectTaskManagerConfig;
} {
  const {
    projectId = new ObjectId().toString(),
    workspaceId = new ObjectId().toString(),
    taskManager,
  } = options;

  const mockUpdateProject = jest.fn().mockImplementation(async (data) => {
    /**
     * Return updated project with new data
     * Preserve null when explicitly passed (e.g. disconnectTaskManager sets taskManager: null)
     */
    const nextTaskManager = data.taskManager !== undefined
      ? data.taskManager
      : (taskManager ?? undefined);

    return {
      _id: new ObjectId(projectId),
      workspaceId: new ObjectId(workspaceId),
      name: 'Test Project',
      integrationId: 'test-integration-id',
      token: 'test-token',
      notifications: [],
      eventGroupingPatterns: [],
      taskManager: nextTaskManager,
    };
  });

  return {
    _id: new ObjectId(projectId),
    workspaceId: new ObjectId(workspaceId),
    name: 'Test Project',
    integrationId: 'test-integration-id',
    token: 'test-token',
    notifications: [],
    eventGroupingPatterns: [],
    taskManager: taskManager ?? undefined,
    updateProject: mockUpdateProject,
  };
}

/**
 * Creates test context with mocked factories
 */
function createMockContext(mockProject: ReturnType<typeof createMockProject>): ResolverContextWithUser {
  const userId = new ObjectId().toString();

  const mockProjectsFactory = {
    findById: jest.fn().mockResolvedValue(mockProject),
  };

  return {
    user: {
      id: userId,
      accessTokenExpired: false,
    },
    factories: {
      projectsFactory: mockProjectsFactory as any,
      workspacesFactory: {} as any,
      usersFactory: {} as any,
      plansFactory: {} as any,
      businessOperationsFactory: {} as any,
      releasesFactory: {} as any,
    },
  };
}

describe('Project Resolver - Task Manager Mutations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('disconnectTaskManager', () => {
    const mockTaskManagerConfig: ProjectTaskManagerConfig = {
      type: 'github',
      autoTaskEnabled: true,
      taskThresholdTotalCount: 10,
      assignAgent: false,
      connectedAt: new Date('2025-01-01'),
      updatedAt: new Date('2025-01-01'),
      config: {
        installationId: '123456',
        repoId: '789012',
        repoFullName: 'owner/repo',
      },
    };

    it('should disconnect Task Manager successfully', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      const result = (await projectResolver.Mutation.disconnectTaskManager(
        {},
        { projectId: mockProject._id.toString() },
        context
      )) as { taskManager: ProjectTaskManagerConfig | null };

      expect(context.factories.projectsFactory.findById).toHaveBeenCalledWith(mockProject._id.toString());
      expect(GitHubService).toHaveBeenCalledTimes(1);
      expect(deleteInstallationMock).toHaveBeenCalledWith('123456');
      expect(mockProject.updateProject).toHaveBeenCalledWith({
        taskManager: null,
      });
      expect(result.taskManager).toBeNull();
    });

    it('should throw error if project not found', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      (context.factories.projectsFactory.findById as jest.Mock).mockResolvedValue(null);

      await expect(
        projectResolver.Mutation.disconnectTaskManager(
          {},
          { projectId: mockProject._id.toString() },
          context
        )
      ).rejects.toThrow(ApolloError);
    });

    it('should throw error for demo project', async () => {
      const mockProject = createMockProject({
        workspaceId: DEMO_WORKSPACE_ID,
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      await expect(
        projectResolver.Mutation.disconnectTaskManager(
          {},
          { projectId: mockProject._id.toString() },
          context
        )
      ).rejects.toThrow('Unable to update demo project');
    });

    it('should handle updateProject errors gracefully', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      /**
       * Reset mock and configure to reject with an error
       */
      mockProject.updateProject.mockReset();
      mockProject.updateProject.mockRejectedValue(new Error('Database error'));

      try {
        await projectResolver.Mutation.disconnectTaskManager(
          {},
          { projectId: mockProject._id.toString() },
          context
        );
        throw new Error('Expected ApolloError to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApolloError);
        expect((error as ApolloError).message).toBe('Failed to disconnect Task Manager');
      }
    });

    it('should work even if taskManager is already null', async () => {
      const mockProject = createMockProject({
        taskManager: null,
      });
      const context = createMockContext(mockProject);

      const result = (await projectResolver.Mutation.disconnectTaskManager(
        {},
        { projectId: mockProject._id.toString() },
        context
      )) as { taskManager: ProjectTaskManagerConfig | null };

      expect(GitHubService).not.toHaveBeenCalled();
      expect(deleteInstallationMock).not.toHaveBeenCalled();
      expect(mockProject.updateProject).toHaveBeenCalledWith({
        taskManager: null,
      });
      expect(result.taskManager).toBeNull();
    });
  });

  describe('updateTaskManagerSettings', () => {
    const mockTaskManagerConfig: ProjectTaskManagerConfig = {
      type: 'github',
      autoTaskEnabled: false,
      taskThresholdTotalCount: 5,
      assignAgent: false,
      connectedAt: new Date('2025-01-01'),
      updatedAt: new Date('2025-01-01'),
      config: {
        installationId: '123456',
        repoId: '789012',
        repoFullName: 'owner/repo',
      },
    };

    it('should update Task Manager settings successfully', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 20,
        assignAgent: true,
      };

      const result = (await projectResolver.Mutation.updateTaskManagerSettings(
        {},
        { input },
        context
      )) as { taskManager: ProjectTaskManagerConfig | null };

      expect(context.factories.projectsFactory.findById).toHaveBeenCalledWith(mockProject._id.toString());
      expect(mockProject.updateProject).toHaveBeenCalledWith({
        taskManager: {
          ...mockTaskManagerConfig,
          autoTaskEnabled: true,
          taskThresholdTotalCount: 20,
          assignAgent: true,
          updatedAt: expect.any(Date),
        },
      });
      expect(result).toBeDefined();
    });

    it('should throw error if project not found', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      (context.factories.projectsFactory.findById as jest.Mock).mockResolvedValue(null);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 20,
        assignAgent: true,
      };

      await expect(
        projectResolver.Mutation.updateTaskManagerSettings(
          {},
          { input },
          context
        )
      ).rejects.toThrow(ApolloError);
    });

    it('should throw error for demo project', async () => {
      const mockProject = createMockProject({
        workspaceId: DEMO_WORKSPACE_ID,
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 20,
        assignAgent: true,
      };

      await expect(
        projectResolver.Mutation.updateTaskManagerSettings(
          {},
          { input },
          context
        )
      ).rejects.toThrow('Unable to update demo project');
    });

    it('should throw error if taskManager is not configured', async () => {
      const mockProject = createMockProject({
        taskManager: null,
      });
      const context = createMockContext(mockProject);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 20,
        assignAgent: true,
      };

      await expect(
        projectResolver.Mutation.updateTaskManagerSettings(
          {},
          { input },
          context
        )
      ).rejects.toThrow(UserInputError);
    });

    it('should throw error if taskThresholdTotalCount is not positive', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 0,
        assignAgent: true,
      };

      await expect(
        projectResolver.Mutation.updateTaskManagerSettings(
          {},
          { input },
          context
        )
      ).rejects.toThrow(UserInputError);
    });

    it('should throw error if taskThresholdTotalCount is negative', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: -5,
        assignAgent: true,
      };

      await expect(
        projectResolver.Mutation.updateTaskManagerSettings(
          {},
          { input },
          context
        )
      ).rejects.toThrow(UserInputError);
    });

    it('should throw error if taskThresholdTotalCount is not a number', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 'not-a-number' as any,
        assignAgent: true,
      };

      await expect(
        projectResolver.Mutation.updateTaskManagerSettings(
          {},
          { input },
          context
        )
      ).rejects.toThrow(UserInputError);
    });

    it('should preserve existing taskManager config and usage when updating settings', async () => {
      const mockTaskManagerWithUsage: ProjectTaskManagerConfig = {
        ...mockTaskManagerConfig,
        usage: {
          dayStartUtc: new Date('2025-01-17T00:00:00.000Z'),
          autoTasksCreated: 5,
        },
      };

      const mockProject = createMockProject({
        taskManager: mockTaskManagerWithUsage,
      });
      const context = createMockContext(mockProject);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 15,
        assignAgent: true,
      };

      await projectResolver.Mutation.updateTaskManagerSettings(
        {},
        { input },
        context
      );

      expect(mockProject.updateProject).toHaveBeenCalledWith({
        taskManager: {
          ...mockTaskManagerWithUsage,
          autoTaskEnabled: true,
          taskThresholdTotalCount: 15,
          assignAgent: true,
          updatedAt: expect.any(Date),
        },
      });
    });

    it('should handle updateProject errors gracefully', async () => {
      const mockProject = createMockProject({
        taskManager: mockTaskManagerConfig,
      });
      const context = createMockContext(mockProject);

      /**
       * Reset mock and configure to reject with an error
       */
      mockProject.updateProject.mockReset();
      mockProject.updateProject.mockRejectedValue(new Error('Database error'));

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 20,
        assignAgent: true,
      };

      try {
        await projectResolver.Mutation.updateTaskManagerSettings(
          {},
          { input },
          context
        );
        throw new Error('Expected ApolloError to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(ApolloError);
        expect((error as ApolloError).message).toBe('Failed to update Task Manager settings');
      }
    });

    it('should update only provided settings and preserve others', async () => {
      const mockProject = createMockProject({
        taskManager: {
          ...mockTaskManagerConfig,
          autoTaskEnabled: false,
          assignAgent: false,
        },
      });
      const context = createMockContext(mockProject);

      const input = {
        projectId: mockProject._id.toString(),
        autoTaskEnabled: true,
        taskThresholdTotalCount: 30,
        assignAgent: true,
      };

      await projectResolver.Mutation.updateTaskManagerSettings(
        {},
        { input },
        context
      );

      const updateCall = mockProject.updateProject.mock.calls[0][0];
      expect(updateCall.taskManager.autoTaskEnabled).toBe(true);
      expect(updateCall.taskManager.taskThresholdTotalCount).toBe(30);
      expect(updateCall.taskManager.assignAgent).toBe(true);
      expect(updateCall.taskManager.config).toEqual(mockTaskManagerConfig.config);
      expect(updateCall.taskManager.type).toBe('github');
      expect(updateCall.taskManager.connectedAt).toEqual(mockTaskManagerConfig.connectedAt);
    });
  });
});

describe('Project Resolver - createProject', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function setupCreateProject() {
    const projectId = new ObjectId();

    const eventsCollectionMock = { createIndex: jest.fn().mockResolvedValue(undefined), createIndexes: jest.fn().mockResolvedValue([]) };
    const repetitionsCollectionMock = { createIndex: jest.fn().mockResolvedValue(undefined) };
    const dailyEventsCollectionMock = { createIndex: jest.fn().mockResolvedValue(undefined) };

    mongoMock.databases.events.createCollection.mockImplementation((name: string) => {
      if (name.startsWith('events:')) {
        return Promise.resolve(eventsCollectionMock);
      }
      if (name.startsWith('repetitions:')) {
        return Promise.resolve(repetitionsCollectionMock);
      }
      if (name.startsWith('dailyEvents:')) {
        return Promise.resolve(dailyEventsCollectionMock);
      }
      return Promise.reject(new Error(`Unexpected collection name: ${name}`));
    });

    const mockProject = {
      _id: projectId,
      createNotificationsRule: jest.fn().mockResolvedValue(undefined),
    };

    const mockProjectsFactory = {
      create: jest.fn().mockResolvedValue(mockProject),
      findById: jest.fn().mockResolvedValue(mockProject),
    };

    const mockWorkspacesFactory = {
      findById: jest.fn().mockResolvedValue({
        _id: new ObjectId(),
        name: 'Test Workspace',
      }),
    };

    const mockUsersFactory = {
      findById: jest.fn().mockResolvedValue({ email: 'test@example.com' }),
    };

    const context = {
      user: { id: new ObjectId().toString() },
      factories: {
        workspacesFactory: mockWorkspacesFactory as any,
        projectsFactory: mockProjectsFactory as any,
        usersFactory: mockUsersFactory as any,
        plansFactory: {} as any,
        businessOperationsFactory: {} as any,
        releasesFactory: {} as any,
      },
    };

    const input = {
      workspaceId: new ObjectId().toString(),
      name: 'Test Project',
      image: '',
    };

    return {
      mockProject,
      eventsCollectionMock,
      repetitionsCollectionMock,
      dailyEventsCollectionMock,
      input,
      createProject: () => projectResolver.Mutation.createProject({}, input, context),
    };
  }

  it('reports the rule failure to Hawk and still publishes project.created', async () => {
    const { mockProject, input, createProject } = setupCreateProject();
    const error = new Error('Rule creation failed');

    mockProject.createNotificationsRule.mockRejectedValueOnce(error);

    await expect(createProject()).resolves.toBe(mockProject);

    expect(HawkCatcher.send).toHaveBeenCalledWith(error);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith('events', 'project.created', expect.any(String), { persistent: true });
    expect(JSON.parse((publish as jest.Mock).mock.calls[0][2])).toEqual({
      projectId: mockProject._id.toString(),
      workspaceId: input.workspaceId,
      name: input.name,
      workspaceName: 'Test Workspace',
    });
  });

  it('should create a timestamp index on the repetitions collection', async () => {
    const { createProject, repetitionsCollectionMock } = setupCreateProject();

    await createProject();

    expect(repetitionsCollectionMock.createIndex).toHaveBeenCalledWith(
      {
        groupHash: 1,
        _id: -1,
      },
      { name: 'groupHashAndId' }
    );

    expect(repetitionsCollectionMock.createIndex).not.toHaveBeenCalledWith(
      { groupHash: 'hashed' },
      expect.anything()
    );

    expect(repetitionsCollectionMock.createIndex).toHaveBeenCalledWith(
      {
        groupHash: 1,
        release: 1,
      },
      { name: 'groupHashAndRelease' }
    );

    expect(repetitionsCollectionMock.createIndex).toHaveBeenCalledWith(
      { timestamp: 1 },
      {
        name: 'timestamp',
        sparse: true,
      }
    );
  });

  it('creates both impact score indexes on the events collection and the lastRepetitionTime index on daily events', async () => {
    const { eventsCollectionMock, dailyEventsCollectionMock, createProject } = setupCreateProject();

    await createProject();

    expect(eventsCollectionMock.createIndexes).toHaveBeenCalledTimes(1);
    expect(eventsCollectionMock.createIndexes).toHaveBeenCalledWith([
      {
        name: 'impactScoreDescAndId',
        key: {
          'impactScore.score': -1,
          _id: 1,
        },
      },
      {
        name: 'impactScoreAscAndId',
        key: {
          'impactScore.score': 1,
          _id: 1,
        },
      },
    ]);
    expect(dailyEventsCollectionMock.createIndex).toHaveBeenCalledWith(
      { lastRepetitionTime: 1 },
      { name: 'lastRepetitionTime_1' }
    );
  });
});

describe('Project resolver event', () => {
  const projectId = new ObjectId();
  const workspaceId = new ObjectId();
  const scores = [0, 0.42, 1, null];
  const groups = scores.map((score, i) => ({
    _id: new ObjectId(),
    groupHash: `group${i}`,
    timestamp: i,
    payload: { title: `Original ${i}`, release: i === 1 ? '42' : 'other' },
    ...(score === null ? {} : { impactScore: { score, runAt: 123 } }),
  }));
  const group = groups[1];
  const repetition = {
    _id: new ObjectId(),
    groupHash: group.groupHash,
    timestamp: 100,
    delta: JSON.stringify({ title: [group.payload.title, 'Latest'], release: ['42', 'later'] }),
    impactScore: { score: 0.99, runAt: 1 },
  };
  const legacyFields = 'id originalEventId payload { title release }';
  const detailQuery = (fields: string, original = group._id, id = repetition._id) => `
    query {
      project(projectId: "${projectId}") {
        event(eventId: "${id}", originalEventId: "${original}") { ${fields} }
      }
    }
  `;
  let db: Db;
  let eventsDb: unknown;

  const selected = (event: typeof groups[number] | typeof repetition, original = event._id) => ({
    id: event._id.toHexString(),
    originalEventId: original.toHexString(),
    payload: 'payload' in event ? event.payload : { title: 'Latest', release: 'later' },
  });

  const run = (source: string, userId: string | null = 'member') => graphql({
    schema,
    source,
    contextValue: {
      user: { id: userId },
      factories: {
        projectsFactory: { findById: async () => ({ _id: projectId, workspaceId }) },
        workspacesFactory: { findById: async () => ({ getMemberInfo: async (id: string) => id === 'member' ? {} : null }) },
      },
    },
  });

  beforeAll(async () => {
    db = client.db(`project_event_${projectId}`);
    eventsDb = mongoMock.databases.events;
    mongoMock.databases.events = db;
    await db.collection(`events:${projectId}`).insertMany(groups);
    await db.collection(`repetitions:${projectId}`).insertOne(repetition);
  });

  afterAll(() => {
    mongoMock.databases.events = eventsDb;
  });

  test.each(groups.map((event, i) => [scores[i], event] as const))('original detail returns the group impact score %s', async (score, event) => {
    const result = await run(detailQuery(`${legacyFields} impactScore`, event._id, event._id));

    expect(result.errors).toBeUndefined();
    expect(result.data?.project).toEqual({ event: { ...selected(event), impactScore: score } });
  });

  test('repetition detail retains its own identity and payload and shows the group impact score', async () => {
    const result = await run(detailQuery(`${legacyFields} impactScore`));

    expect(result.errors).toBeUndefined();
    expect(result.data?.project).toEqual({ event: { ...selected(repetition, group._id), impactScore: 0.42 } });
  });

  test('existing selection works without requesting the impact score', async () => {
    const result = await run(detailQuery(legacyFields));

    expect(result.errors).toBeUndefined();
    expect(result.data?.project).toEqual({ event: selected(repetition, group._id) });
  });

  test.each([
    ['signed-out users', null, 'UNAUTHENTICATED'],
    ['nonmembers', 'nonmember', 'FORBIDDEN'],
  ] as const)('detail discloses nothing to %s', async (_label, userId, code) => {
    const result = await run(detailQuery(`${legacyFields} impactScore`), userId);

    expect(result.data?.project).toBeNull();
    expect(result.errors?.[0].extensions.code).toBe(code);
  });
});

describe('Project resolver removeProject', () => {
  let eventsDb: Db;

  beforeAll(() => {
    eventsDb = client.db(`project_removal_${new ObjectId()}`);
    mongoMock.databases.events = eventsDb;
    mongoMock.databases.hawk = client.db(`project_removal_hawk_${new ObjectId()}`);
  });

  afterAll(() => {
    mongoMock.databases.events = { createCollection: jest.fn() };
    delete mongoMock.databases.hawk;
  });

  test('removing a project deletes its collections and scoring records', async () => {
    const removedProjectId = new ObjectId();
    const retainedProjectId = new ObjectId();
    const removedProject = { _id: removedProjectId, workspaceId: new ObjectId(), remove: jest.fn() };
    const workspace = { _id: removedProject.workspaceId, getMemberInfo: jest.fn().mockResolvedValue({ isAdmin: true }) };
    const collections = ['events', 'dailyEvents', 'repetitions'].map(prefix => `${prefix}:${removedProjectId}`);
    const records = eventsDb.collection('eventsScoring');
    const eventId = new ObjectId();
    const retainedRecord = { projectId: retainedProjectId.toHexString(), eventId, runAt: 0, createdAt: new Date(), outcome: { score: 0.1 } };
    const removedRecords = [0, 1].map(runAt => ({ projectId: removedProjectId.toHexString(), eventId, runAt, createdAt: new Date(), outcome: { score: 0.1 } }));

    for (const name of collections) {
      await eventsDb.createCollection(name);
    }
    await records.insertMany([...removedRecords, retainedRecord]);

    const result = await graphql({
      schema,
      source: `mutation { removeProject(projectId: "${removedProjectId}") }`,
      contextValue: {
        user: { id: new ObjectId().toHexString() },
        factories: {
          projectsFactory: { findById: async () => removedProject },
          workspacesFactory: { findById: async () => workspace },
        },
      },
    });

    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ removeProject: true });
    expect(removedProject.remove).toHaveBeenCalledTimes(1);
    expect(await eventsDb.listCollections({ name: { $in: collections } }).toArray()).toEqual([]);
    expect(await records.find({ projectId: removedProjectId.toHexString() }).toArray()).toEqual([]);
    expect(await records.find({ projectId: retainedProjectId.toHexString() }).toArray()).toEqual([ retainedRecord ]);
  });
});
