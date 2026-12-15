import '../../../src/env-test';
import express from 'express';
import { get } from 'http';
import { Db, MongoClient, ObjectId } from 'mongodb';
import { generateText, streamText } from 'ai';
import { graphql, GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql';
import HawkCatcher from '@hawk.so/nodejs';
import { databases } from '../../../src/mongo';
import { createAiStreamRouter } from '../../../src/services/askAi/routes';
import { makeExpressRequest } from '../../helpers/expressRequest';
import * as holdback from '../../../src/services/askAi/security/holdback';
import { requestContext } from '../../../src/utils/requestContext';
import productionSchema from '../../../src/schema';

/**
 * The askAi tracking chain imports src/mongo, which loads the metrics module
 * with its default collectors and slow-operation alerts; stubbed to keep
 * this test isolated.
 */
jest.mock('../../../src/metrics', () => ({
  setupMongoMetrics: jest.fn(),
  withMongoMetrics: (options: unknown) => options,
}));
jest.mock('../../../src/integrations/github/service', () => require('../../__mocks__/github-service'));
jest.mock('../../../src/utils/telegram', () => ({ sendMessage: jest.fn() }));
jest.mock('ai', () => ({ generateText: jest.fn(), streamText: jest.fn() }));
jest.mock('@hawk.so/nodejs', () => ({ __esModule: true, default: { send: jest.fn() } }));
jest.mock('../../../src/resolvers/helpers/eventsFactory', () => ({
  __esModule: true,
  default: jest.fn((_context, id) => ({ projectId: id, getEventRepetition: mockGetEvent })),
  getEventsFactory: jest.fn((_context, id) => ({ projectId: id, getEventRepetition: mockGetEvent })),
}));

const mockGetEvent = jest.fn();
const resolver = require('../../../src/resolvers/event').Event.aiSuggestion;
const userId = new ObjectId();
const workspaceId = new ObjectId();
const projectId = new ObjectId('abcdefabcdefabcdefabcdef');
const eventId = new ObjectId();
const originalEventId = new ObjectId();
let db: Db;
let client: MongoClient;
let allowed = true;

function context(): any {
  return {
    user: { id: userId.toHexString() },
    factories: {
      projectsFactory: { findById: async () => ({ workspaceId }) },
      workspacesFactory: { findById: async () => ({ getMemberInfo: async () => allowed ? {} : null }) },
    },
  };
}

/**
 * Run the given work with the authenticated actor in the request context,
 * the way the server's middleware does for real requests.
 *
 * @typeParam T - Work result.
 * @param work - Callback to run as the actor.
 * @returns The work result.
 */
function asUser<T>(work: () => T): T {
  return requestContext.run({ userId: userId.toHexString() }, work);
}

function app(): express.Application {
  const instance = express();

  instance.use((req: any, _res, next) => {
    const ctx = context();

    req.context = ctx;
    requestContext.run({ userId: ctx.user.id }, next);
  });
  instance.use('/integration/ai', createAiStreamRouter());

  return instance;
}

function query(): Record<string, string> {
  return {
    projectId: projectId.toHexString(),
    eventId: eventId.toHexString(),
    originalEventId: originalEventId.toHexString(),
  };
}

function stream(parts: unknown[]): void {
  (streamText as jest.Mock).mockReturnValue({
    fullStream: (async function * () { yield * parts; })(),
  });
}

async function facts(outcome?: string, usage?: { inputTokens: number; outputTokens: number }): Promise<any[]> {
  for (let n = 0; n < 100; n++) {
    const records = await db.collection('askAiCalls').find({}).toArray();

    if (!outcome || records.some((item) => item.outcome === outcome &&
      (!usage || (item.inputTokens === usage.inputTokens && item.outputTokens === usage.outputTokens)))) {
      return records;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Missing outcome ${outcome}`);
}

beforeAll(async () => {
  client = await new MongoClient(process.env.MONGO_URL!).connect();
  db = client.db('askAiEntryPointsTest');
  databases.hawk = db;
});

afterAll(async () => {
  databases.hawk = null;
  await db.dropDatabase();
  await client.close();
});

beforeEach(async () => {
  jest.clearAllMocks();
  allowed = true;
  await db.collection('askAiCalls').deleteMany({});
  await db.collection('workspaces').deleteMany({});
  await db.collection('plans').deleteMany({});
  await db.collection('projects').deleteMany({});
  await db.collection(`projects:${workspaceId}`).deleteMany({});
  const plan = (await db.collection('plans').insertOne({ monthlyCharge: 0 })).insertedId;

  await db.collection('workspaces').insertOne({ _id: workspaceId, tariffPlanId: plan });
  await db.collection('projects').insertOne({ _id: projectId, workspaceId });
  mockGetEvent.mockResolvedValue({ _id: eventId, originalEventId, payload: { title: 'private event' } });
});

test('GraphQL resolver records success and final usage with authorized actor and workspace', async () => {
  (generateText as jest.Mock).mockResolvedValue({ text: 'answer', totalUsage: { inputTokens: 100, outputTokens: 20 } });
  const result = await asUser(() => resolver({ projectId: projectId.toHexString(), _id: eventId, originalEventId }, {}, context()));
  const [record] = await facts('success');

  expect(result).toBe('answer');
  expect(record.userId).toEqual(userId);
  expect(record.workspaceId).toEqual(workspaceId);
  expect(record.tierAtStart).toBe('free');
  expect(record.inputTokens).toBe(100);
  expect(record.outputTokens).toBe(20);
  expect(JSON.stringify(record)).not.toContain('private event');
});

test('GraphQL does not invoke suggestion for an unresolved parent event', async () => {
  const eventType = new GraphQLObjectType({
    name: 'TestEvent',
    fields: { aiSuggestion: { type: GraphQLString, resolve: resolver } },
  });
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: { event: { type: eventType, resolve: () => null } },
    }),
  });
  const result = await graphql({ schema, source: '{ event { aiSuggestion } }', contextValue: context() });

  expect(result.errors).toBeUndefined();
  expect(result.data?.event).toBeNull();
  expect(await facts()).toHaveLength(0);
  expect(generateText).not.toHaveBeenCalled();
});

test('production GraphQL refuses unauthorized project access before usage is recorded', async () => {
  allowed = false;
  const result = await asUser(() => graphql({
    schema: productionSchema,
    source: 'query($project: ID!, $event: ID!, $original: ID!) { project(projectId: $project) { event(eventId: $event, originalEventId: $original) { aiSuggestion } } }',
    variableValues: { project: projectId.toHexString(), event: eventId.toHexString(), original: originalEventId.toHexString() },
    contextValue: context(),
  }));

  expect(result.errors).toHaveLength(1);
  expect(result.data?.project).toBeNull();
  expect(await facts()).toHaveLength(0);
  expect(generateText).not.toHaveBeenCalled();
});

test('production GraphQL resolves attribution for BSON and uppercase IDs without rechecking membership', async () => {
  const ctx = context();
  const membership = jest.fn().mockResolvedValueOnce({}).mockRejectedValue(new Error('unexpected second membership lookup'));
  const workspaceLookup = jest.fn().mockResolvedValueOnce({ getMemberInfo: membership })
    .mockRejectedValue(new Error('unexpected second workspace lookup'));

  ctx.factories.projectsFactory.findById = jest.fn().mockResolvedValue({ _id: projectId, workspaceId });
  ctx.factories.workspacesFactory.findById = workspaceLookup;
  (generateText as jest.Mock).mockResolvedValue({ text: 'answer', totalUsage: { inputTokens: 100, outputTokens: 20 } });
  const result = await asUser(() => graphql({
    schema: productionSchema,
    source: 'query($project: ID!, $event: ID!, $original: ID!) { project(projectId: $project) { event(eventId: $event, originalEventId: $original) { aiSuggestion } } }',
    variableValues: { project: projectId.toHexString().toUpperCase(), event: eventId.toHexString(), original: originalEventId.toHexString() },
    contextValue: ctx,
  }));
  const [record] = await facts('success');

  expect(result.errors).toBeUndefined();
  expect(result.data).toEqual({ project: { event: { aiSuggestion: 'answer' } } });
  expect(workspaceLookup).toHaveBeenCalledTimes(1);
  expect(membership).toHaveBeenCalledTimes(1);
  expect(record.userId).toEqual(userId);
  expect(record.workspaceId).toEqual(workspaceId);
  expect(record.inputTokens).toBe(100);
  expect(record.outputTokens).toBe(20);
});

test('production GraphQL records the same facts through Workspace.projects without checking membership again', async () => {
  const ctx = context();
  const unexpectedMembership = jest.fn().mockRejectedValue(new Error('unexpected membership lookup'));

  ctx.factories.workspacesFactory.findById = unexpectedMembership;
  ctx.factories.usersFactory = {
    findById: jest.fn().mockResolvedValue({ getWorkspacesIds: jest.fn().mockResolvedValue([workspaceId.toHexString()]) }),
  };
  ctx.factories.workspacesFactory.findManyByIds = jest.fn().mockResolvedValue([{ _id: workspaceId }]);
  await db.collection(`projects:${workspaceId}`).insertOne({ projectId });
  (generateText as jest.Mock).mockResolvedValue({ text: 'answer', totalUsage: { inputTokens: 100, outputTokens: 20 } });
  const result = await asUser(() => graphql({
    schema: productionSchema,
    source: 'query($workspace: ID!, $event: ID!, $original: ID!) { workspaces(ids: [$workspace]) { projects { event(eventId: $event, originalEventId: $original) { aiSuggestion } } } }',
    variableValues: { workspace: workspaceId.toHexString(), event: eventId.toHexString(), original: originalEventId.toHexString() },
    contextValue: ctx,
  }));

  expect(result.errors).toBeUndefined();
  expect(result.data).toEqual({ workspaces: [{ projects: [{ event: { aiSuggestion: 'answer' } }] }] });
  expect(unexpectedMembership).not.toHaveBeenCalled();
  const records = await facts('success');

  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ userId, workspaceId, tierAtStart: 'free', inputTokens: 100, outputTokens: 20 });
});

test('missing project attribution preserves the answer without another authorization read', async () => {
  const ctx = context();
  const workspaceLookup = jest.fn().mockRejectedValue(new Error('unexpected authorization read'));

  await db.collection('projects').deleteOne({ _id: projectId });
  ctx.factories.workspacesFactory.findById = workspaceLookup;
  (generateText as jest.Mock).mockResolvedValue({ text: 'answer', totalUsage: { inputTokens: 100 } });
  expect(await asUser(() => resolver({ projectId, _id: eventId, originalEventId }, {}, ctx))).toBe('answer');
  expect(workspaceLookup).not.toHaveBeenCalled();
  expect(await facts()).toHaveLength(0);
});

test('without an authenticated actor a service call leaves no usage record', async () => {
  (generateText as jest.Mock).mockResolvedValue({ text: 'answer', totalUsage: { inputTokens: 100 } });
  expect(await resolver({ projectId, _id: eventId, originalEventId }, {}, { user: {} })).toBe('answer');
  expect(await facts()).toHaveLength(0);
});

test('GraphQL empty and rejected answers are failures without changing their result', async () => {
  (generateText as jest.Mock).mockResolvedValueOnce({ text: '', totalUsage: { inputTokens: 0 } });
  expect(await asUser(() => resolver({ projectId: projectId.toHexString(), _id: eventId, originalEventId }, {}, context()))).toBe('');
  expect((await facts('failure'))[0].inputTokens).toBe(0);
  await db.collection('askAiCalls').deleteMany({});
  (generateText as jest.Mock).mockImplementationOnce(async ({ prompt }: { prompt: string }) => ({
    text: prompt.match(/<<UNTRUSTED_DIAGNOSTIC_DATA ([0-9a-f]{32})>>/)?.[1],
    totalUsage: { inputTokens: 50, outputTokens: 5 },
  }));
  const result = await asUser(() => resolver({ projectId: projectId.toHexString(), _id: eventId, originalEventId }, {}, context()));

  expect(result).toBe('Could not generate an answer.');
  expect((await facts('failure'))[0].outputTokens).toBe(5);
});

test('GraphQL records success when usable provider text matches the fallback message', async () => {
  const text = 'Could not generate an answer.';

  (generateText as jest.Mock).mockResolvedValue({ text });
  expect(await asUser(() => resolver({ projectId, _id: eventId, originalEventId }, {}, context()))).toBe(text);
  expect(await facts('success')).toHaveLength(1);
});

test('GraphQL preserves text and records usage on a provider error finish', async () => {
  (generateText as jest.Mock).mockResolvedValue({
    text: 'answer', finishReason: 'error', totalUsage: { inputTokens: 9, outputTokens: 0 },
  });
  const result = await asUser(() => resolver({ projectId, _id: eventId, originalEventId }, {}, context()));
  const [record] = await facts('failure');

  expect(result).toBe('answer');
  expect(record.inputTokens).toBe(9);
  expect(record.outputTokens).toBe(0);
});

test('SSE preserves text and records usage on a provider error finish', async () => {
  stream([
    { type: 'text-delta', text: 'answer' },
    { type: 'finish', finishReason: 'error', totalUsage: { inputTokens: 9, outputTokens: 0 } },
  ]);
  const response = await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query(), (res) => {
    const write = res.write.bind(res);

    res.write = ((chunk: any) => {
      const result = write(chunk);

      res.emit('close');

      return result;
    }) as typeof res.write;
  });
  const [record] = await facts('failure');

  expect(response.body).toBe('data: {"type":"text-delta","delta":"answer"}\n\n');
  expect(record.inputTokens).toBe(9);
  expect(record.outputTokens).toBe(0);
});

test('SSE records successful final usage without exposing provider parts', async () => {
  stream([
    { type: 'finish-step', usage: { inputTokens: 999, outputTokens: 999 } },
    { type: 'text-delta', text: 'answer' },
    { type: 'finish', totalUsage: { inputTokens: 100, outputTokens: 20 } },
  ]);
  const response = await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query());
  const [record] = await facts('success');

  expect(response.status).toBe(200);
  expect(response.body).toBe('data: {"type":"text-delta","delta":"answer"}\n\n');
  expect(record.inputTokens).toBe(100);
  expect(record.outputTokens).toBe(20);
  expect(record.userId).toEqual(userId);
  expect(record.workspaceId).toEqual(workspaceId);
});

test('SSE serves a real loopback HTTP request and records the result', async () => {
  stream([
    { type: 'text-delta', text: 'answer' },
    { type: 'finish', totalUsage: { inputTokens: 100, outputTokens: 20 } },
  ]);
  const server = app().listen(0, '127.0.0.1');

  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();

    if (!address || typeof address === 'string') {
      throw new Error('Loopback listener did not provide a port');
    }
    const response = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      get(`http://127.0.0.1:${address.port}/integration/ai/stream?${new URLSearchParams(query())}`, (res) => {
        let body = '';

        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }).on('error', reject);
    });

    expect(response.status).toBe(200);
    expect(response.body).toBe('data: {"type":"text-delta","delta":"answer"}\n\n');
    expect((await facts('success'))[0].inputTokens).toBe(100);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('SSE refusal and malformed IDs do not create starts; valid missing event fails', async () => {
  allowed = false;
  expect((await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query())).status).toBe(403);
  allowed = true;
  mockGetEvent.mockResolvedValue(null);
  expect((await makeExpressRequest(app(), 'GET', '/integration/ai/stream', { ...query(), eventId: 'bad' })).status).toBe(404);
  expect(await facts()).toHaveLength(0);
  expect((await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query())).status).toBe(404);
  expect(await facts('failure')).toHaveLength(1);
});

test('SSE records a pending start before the answer finishes', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });

  (streamText as jest.Mock).mockReturnValue({
    fullStream: (async function * () {
      await gate;
      yield { type: 'text-delta', text: 'answer' };
    })(),
  });
  const response = makeExpressRequest(app(), 'GET', '/integration/ai/stream', query());
  let records: any[] = [];

  for (let n = 0; n < 100 && !records.length; n++) {
    records = await facts();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(records).toHaveLength(1);
  expect(records[0].outcome).toBeNull();
  release();
  expect((await response).status).toBe(200);
  expect(await facts('success')).toHaveLength(1);
});

test.each([
  { scenario: 'without final usage', usage: undefined },
  { scenario: 'with final usage from the pending provider read', usage: { inputTokens: 100, outputTokens: 0 } },
])('SSE disconnect records interruption $scenario', async ({ usage }) => {
  let closeConnection = (): void => {};

  (streamText as jest.Mock).mockReturnValue({
    fullStream: (async function * () {
      yield { type: 'text-delta', text: 'a long enough answer to escape the guard holdback' };
      closeConnection();
      await facts('interrupted');

      if (usage) {
        yield { type: 'finish', totalUsage: usage };
      }
    })(),
  });
  const response = await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query(), (res) => {
    closeConnection = () => { res.emit('close'); };
  });
  const records = await facts('interrupted', usage);

  expect(response.status).toBe(200);
  expect(response.body).toBe('data: {"type":"text-delta","delta":"a long enough answ"}\n\n');
  expect(records).toHaveLength(1);
  expect(records[0].inputTokens).toBe(usage?.inputTokens ?? null);
  expect(records[0].outputTokens).toBe(usage?.outputTokens ?? null);
});

test('SSE keeps final usage observed before a guard rejection at flush', async () => {
  const guard = jest.spyOn(holdback, 'createStreamGuard').mockReturnValue({
    push: () => ({ rejected: false, emit: '' }),
    flush: () => ({ rejected: true }),
  });

  stream([
    { type: 'text-delta', text: 'answer' },
    { type: 'finish', totalUsage: { inputTokens: 42, outputTokens: 0 } },
  ]);
  const response = await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query());
  const [record] = await facts('failure');

  expect(response.body).toContain('Could not generate an answer.');
  expect(record.inputTokens).toBe(42);
  expect(record.outputTokens).toBe(0);
  guard.mockRestore();
});

test('SSE guard rejection latches failure before a subsequent close', async () => {
  (streamText as jest.Mock).mockImplementation(({ prompt }: { prompt: string }) => ({
    fullStream: (async function * () {
      const nonce = prompt.match(/<<UNTRUSTED_DIAGNOSTIC_DATA ([0-9a-f]{32})>>/)![1];

      yield { type: 'text-delta', text: nonce };
    })(),
  }));
  const response = await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query(), (res) => {
    const write = res.write.bind(res);

    res.write = ((chunk: any) => {
      const result = write(chunk);

      if (String(chunk).includes('"type":"error"')) {
        res.emit('close');
      }

      return result;
    }) as typeof res.write;
  });

  expect(response.body).toContain('Could not generate an answer.');
  expect(await facts('failure')).toHaveLength(1);
});

test.each(['start', 'terminal'])('usage %s failure preserves GraphQL and SSE results', async (failure) => {
  const wrapped = new Proxy(db, {
    get(target, property) {
      if (property === 'collection') {
        return (name: string) => {
          const collection = target.collection(name);

          if (name !== 'askAiCalls') {
            return collection;
          }

          return new Proxy(collection, {
            get(inner, key) {
              if (key === 'updateOne') {
                return (...args: any[]) => {
                  const isStart = Boolean(args[2]?.upsert);

                  if ((failure === 'start') === isStart) {
                    return Promise.reject(new Error('private event answer prompt'));
                  }

                  return (inner.updateOne as any)(...args);
                };
              }
              const value = (inner as any)[key];

              return typeof value === 'function' ? value.bind(inner) : value;
            },
          });
        };
      }
      const value = (target as any)[property];

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  databases.hawk = wrapped;
  (generateText as jest.Mock).mockResolvedValue({ text: 'answer', totalUsage: { inputTokens: 10 } });
  expect(await asUser(() => resolver({ projectId: projectId.toHexString(), _id: eventId, originalEventId }, {}, context()))).toBe('answer');
  stream([{ type: 'text-delta', text: 'answer' }]);
  const response = await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query());

  expect(response.body).toBe('data: {"type":"text-delta","delta":"answer"}\n\n');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const records = await facts();

  expect(records).toHaveLength(failure === 'start' ? 0 : 2);
  expect(records.every((record) => record.outcome === null)).toBe(true);
  const message = `Ask AI usage ${failure} failed`;
  const expected = failure === 'start'
    ? [message, message, 'Ask AI usage terminal update found no start', 'Ask AI usage terminal update found no start']
    : [message, message];

  expect((HawkCatcher.send as jest.Mock).mock.calls.map(([error]) => error.message).sort()).toEqual(expected.sort());
  databases.hawk = db;
});

test.each(['start', 'terminal'])('usage %s timeout preserves GraphQL and SSE results', async (failure) => {
  databases.hawk = new Proxy(db, {
    get(target, property) {
      if (property === 'collection') {
        return (name: string) => {
          const collection = target.collection(name);

          if (name !== 'askAiCalls') {
            return collection;
          }

          return new Proxy(collection, {
            get(inner, key) {
              if (key === 'updateOne') {
                return (...args: any[]) => {
                  const isStart = Boolean(args[2]?.upsert);

                  return (failure === 'start') === isStart
                    ? new Promise(() => undefined)
                    : (inner.updateOne as any)(...args);
                };
              }
              const value = (inner as any)[key];

              return typeof value === 'function' ? value.bind(inner) : value;
            },
          });
        };
      }
      const value = (target as any)[property];

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  (generateText as jest.Mock).mockResolvedValue({ text: 'answer', totalUsage: { inputTokens: 10 } });
  const before = Date.now();

  expect(await asUser(() => resolver({ projectId: projectId.toHexString(), _id: eventId, originalEventId }, {}, context()))).toBe('answer');
  stream([{ type: 'text-delta', text: 'answer' }]);
  const response = await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query());

  expect(response.body).toBe('data: {"type":"text-delta","delta":"answer"}\n\n');
  expect(Date.now() - before).toBeLessThan(1500);
  await new Promise((resolve) => setTimeout(resolve, 270));
  const records = await facts();

  expect(records).toHaveLength(failure === 'start' ? 0 : 2);
  expect(records.every((record) => record.outcome === null)).toBe(true);
  databases.hawk = db;
});

test('SSE empty EOF and provider error record failure', async () => {
  stream([]);
  expect((await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query())).body).toBe('');
  expect(await facts('failure')).toHaveLength(1);
  await db.collection('askAiCalls').deleteMany({});
  stream([{ type: 'error', error: new Error('test provider failure') }]);
  const response = await makeExpressRequest(app(), 'GET', '/integration/ai/stream', query());

  expect(response.body).toContain('Could not generate an answer.');
  expect(await facts('failure')).toHaveLength(1);
});
