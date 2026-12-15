import { Db, MongoClient, ObjectId } from 'mongodb';
import HawkCatcher from '@hawk.so/nodejs';
import { databases } from '../../../src/mongo';
import { AskAiCall, AskAiUsage, writeAskAiStart, writeAskAiTerminal } from '../../../src/services/askAi/usage';

jest.mock('@hawk.so/nodejs', () => ({
  __esModule: true,
  default: { send: jest.fn() },
}));

let client: MongoClient;
let db: Db;

beforeAll(async () => {
  client = await new MongoClient(process.env.MONGO_URL!).connect();
  db = client.db('askAiUsageTest');
  databases.hawk = db;
});

afterAll(async () => {
  databases.hawk = null;
  await db.dropDatabase();
  await client.close();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await db.collection('askAiCalls').deleteMany({});
  await db.collection('workspaces').deleteMany({});
  await db.collection('plans').deleteMany({});
  await db.collection('projects').deleteMany({});
});

/**
 * Start recording one call against the active Hawk database
 *
 * @param userId - Authenticated actor ID.
 * @param projectId - Project the suggestion is about.
 * @returns The ready promise of the started usage record.
 */
function startUsage(userId: ObjectId, projectId: ObjectId): Promise<ObjectId | null> {
  const usage = new AskAiUsage({
    userId,
    projectId,
    eventId: new ObjectId(),
    originalEventId: new ObjectId(),
  });

  return usage.ready;
}

/**
 * Message of the last tracking failure reported to Hawk, if any
 *
 * @returns The reported message, or undefined.
 */
function lastReport(): string | undefined {
  const calls = (HawkCatcher.send as jest.Mock).mock.calls;

  return calls.length ? String((calls[calls.length - 1][0] as Error).message) : undefined;
}

function call(): AskAiCall {
  return {
    _id: new ObjectId(),
    userId: new ObjectId(),
    workspaceId: new ObjectId(),
    startedAt: new Date('2026-01-02T23:59:59Z'),
    tierAtStart: 'free',
    outcome: null,
    inputTokens: null,
    outputTokens: null,
  };
}

test('starts are idempotent and terminal facts are independent first writes', async () => {
  const first = call();

  await writeAskAiStart(db, first);
  await writeAskAiStart(db, { ...first, userId: new ObjectId(), startedAt: new Date(), tierAtStart: 'paid' });
  await Promise.all([
    writeAskAiTerminal(db, first._id, 'success', { inputTokens: 0 }),
    writeAskAiTerminal(db, first._id, 'failure', { outputTokens: 20 }),
  ]);
  await expect(writeAskAiTerminal(db, first._id, 'interrupted', { inputTokens: 100, outputTokens: 30 })).resolves.toBe(true);
  const saved = await db.collection<AskAiCall>('askAiCalls').findOne({ _id: first._id });

  expect(await db.collection('askAiCalls').countDocuments()).toBe(1);
  expect(saved?.userId).toEqual(first.userId);
  expect(saved?.workspaceId).toEqual(first.workspaceId);
  expect(saved?.startedAt).toEqual(first.startedAt);
  expect(saved?.tierAtStart).toBe('free');
  expect(['success', 'failure']).toContain(saved?.outcome);
  expect(saved?.inputTokens).toBe(0);
  expect(saved?.outputTokens).toBe(20);
});

test('terminal write cannot create a missing start', async () => {
  await expect(writeAskAiTerminal(db, new ObjectId(), 'success', { inputTokens: 10 })).resolves.toBe(false);
  expect(await db.collection('askAiCalls').countDocuments()).toBe(0);
});

test('snapshots fresh plan charge, including a generated free plan id and unresolved charge', async () => {
  const user = new ObjectId();
  const workspace = new ObjectId();
  const project = (await db.collection('projects').insertOne({ workspaceId: workspace })).insertedId;
  const free = (await db.collection('plans').insertOne({ monthlyCharge: 0 })).insertedId;
  const paid = (await db.collection('plans').insertOne({ monthlyCharge: 20 })).insertedId;

  await db.collection('workspaces').insertOne({ _id: workspace, tariffPlanId: free });
  const before = Date.now();
  const freeId = await startUsage(user, project);
  const after = Date.now();

  await db.collection('workspaces').updateOne({ _id: workspace }, { $set: { tariffPlanId: paid } });
  const paidId = await startUsage(user, project);

  await db.collection('workspaces').updateOne({ _id: workspace }, { $set: { tariffPlanId: new ObjectId() } });
  const unknownId = await startUsage(user, project);
  const invalid = (await db.collection('plans').insertOne({ monthlyCharge: -1 })).insertedId;

  await db.collection('workspaces').updateOne({ _id: workspace }, { $set: { tariffPlanId: invalid } });
  const invalidId = await startUsage(user, project);
  const saved = await db.collection<AskAiCall>('askAiCalls').find({}).toArray();
  const freeCall = saved.find((item) => item._id.equals(freeId!));

  expect(freeCall?.userId).toEqual(user);
  expect(freeCall?.workspaceId).toEqual(workspace);
  expect(freeCall?.startedAt.getTime()).toBeGreaterThanOrEqual(before);
  expect(freeCall?.startedAt.getTime()).toBeLessThanOrEqual(after);
  expect(freeCall?.tierAtStart).toBe('free');
  expect(saved.find((item) => item._id.equals(paidId!))?.tierAtStart).toBe('paid');
  expect(saved.find((item) => item._id.equals(unknownId!))?.tierAtStart).toBeNull();
  expect(saved.find((item) => item._id.equals(invalidId!))?.tierAtStart).toBeNull();
});

test('attribution crossing UTC midnight keeps the processing start on the original day', async () => {
  const startedAt = new Date('2026-01-02T23:59:59.980Z');
  const user = new ObjectId();
  const workspace = new ObjectId();
  const project = new ObjectId();
  const updateOne = jest.fn().mockResolvedValue({ acknowledged: true });
  const fakeDb = {
    collection: (name: string) => {
      if (name === 'projects') {
        return { findOne: async () => ({ workspaceId: workspace }) };
      }
      if (name === 'workspaces') {
        return { aggregate: () => ({ toArray: async () => {
          jest.setSystemTime(new Date('2026-01-03T00:00:00.010Z'));

          return [ { charge: 20 } ];
        } }) };
      }

      return { updateOne };
    },
  } as unknown as Db;

  jest.useFakeTimers({ now: startedAt });

  try {
    databases.hawk = fakeDb;
    const usage = new AskAiUsage({ userId: user, projectId: project, eventId: new ObjectId(), originalEventId: new ObjectId() });
    const id = await usage.ready;

    expect(id).not.toBeNull();
    expect(updateOne).toHaveBeenCalledWith({ _id: id }, {
      $setOnInsert: expect.objectContaining({ startedAt, workspaceId: workspace, tierAtStart: 'paid' }),
    }, { upsert: true });
  } finally {
    databases.hawk = db;
    jest.useRealTimers();
  }
});

test('a plan upgrade while the start write waits does not change the snapshot', async () => {
  const workspace = new ObjectId();
  const project = (await db.collection('projects').insertOne({ workspaceId: workspace })).insertedId;
  const free = (await db.collection('plans').insertOne({ monthlyCharge: 0 })).insertedId;
  const paid = (await db.collection('plans').insertOne({ monthlyCharge: 30 })).insertedId;

  await db.collection('workspaces').insertOne({ _id: workspace, tariffPlanId: free });
  let release!: () => void;
  let waiting!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { waiting = resolve; });
  const fakeDb = {
    collection: (name: string) => name === 'askAiCalls'
      ? { updateOne: async (...args: Parameters<ReturnType<Db['collection']>['updateOne']>) => {
        waiting();
        await gate;
        return db.collection('askAiCalls').updateOne(...args);
      } }
      : db.collection(name),
  } as unknown as Db;

  databases.hawk = fakeDb;
  const pending = startUsage(new ObjectId(), project);

  await entered;
  await db.collection('workspaces').updateOne({ _id: workspace }, { $set: { tariffPlanId: paid } });
  release();
  const first = await pending;
  databases.hawk = db;
  const second = await startUsage(new ObjectId(), project);
  const calls = await db.collection<AskAiCall>('askAiCalls').find({}).toArray();

  expect(calls.find((item) => item._id.equals(first!))?.tierAtStart).toBe('free');
  expect(calls.find((item) => item._id.equals(second!))?.tierAtStart).toBe('paid');
});

test('lookup timeout records null tier within the shared deadline', async () => {
  const user = new ObjectId();
  const workspace = new ObjectId();
  const project = (await db.collection('projects').insertOne({ workspaceId: workspace })).insertedId;
  const fakeDb = {
    collection: (name: string) => name === 'workspaces'
      ? { aggregate: () => ({ toArray: () => new Promise(() => undefined) }) }
      : db.collection(name),
  } as unknown as Db;
  const started = Date.now();

  databases.hawk = fakeDb;
  const id = await startUsage(user, project);
  databases.hawk = db;

  expect(Date.now() - started).toBeLessThan(400);
  expect(id).not.toBeNull();
  expect((await db.collection<AskAiCall>('askAiCalls').findOne({ _id: id! }))?.tierAtStart).toBeNull();
  expect(lastReport()).toBe('Ask AI usage tier lookup timed out');
});

test('resolves stored project workspace and normalizes its string representation', async () => {
  const user = new ObjectId();
  const workspace = new ObjectId();
  const projects = db.collection('projects');
  const project = (await projects.insertOne({ workspaceId: workspace })).insertedId;
  const stringProject = (await projects.insertOne({ workspaceId: workspace.toHexString() })).insertedId;

  for (const projectId of [project, stringProject]) {
    const id = await startUsage(user, projectId);
    const saved = await db.collection<AskAiCall>('askAiCalls').findOne({ _id: id! });

    expect(saved?.workspaceId).toEqual(workspace);
    expect(saved?.userId).toEqual(user);
    expect(saved?.tierAtStart).toBeNull();
  }
});

test('missing or invalid project workspace skips recording', async () => {
  const invalid = (await db.collection('projects').insertOne({ workspaceId: 'invalid' })).insertedId;
  const missing = (await db.collection('projects').insertOne({})).insertedId;

  for (const project of [new ObjectId(), missing, invalid]) {
    expect(await startUsage(new ObjectId(), project)).toBeNull();
  }
  expect(await db.collection('askAiCalls').countDocuments()).toBe(0);
});

test.each(['failure', 'timeout'])('project lookup %s skips recording without leaking errors', async (mode) => {
  const fakeDb = {
    collection: (name: string) => name === 'projects'
      ? { findOne: () => mode === 'failure' ? Promise.reject(new Error('private data')) : new Promise(() => undefined) }
      : db.collection(name),
  } as unknown as Db;

  databases.hawk = fakeDb;
  expect(await startUsage(new ObjectId(), new ObjectId())).toBeNull();
  databases.hawk = db;

  expect(await db.collection('askAiCalls').countDocuments()).toBe(0);
  expect(lastReport()).toBe(`Ask AI usage workspace lookup ${mode === 'failure' ? 'failed' : 'timed out'}`);
});

test('project and tier lookups share the attribution deadline', async () => {
  const workspace = new ObjectId();
  const project = (await db.collection('projects').insertOne({ workspaceId: workspace })).insertedId;
  const fakeDb = {
    collection: (name: string) => {
      if (name === 'projects') {
        return { findOne: () => new Promise((resolve) => setTimeout(() => resolve({ workspaceId: workspace }), 70)) };
      }
      if (name === 'workspaces') {
        return { aggregate: () => ({ toArray: () => new Promise((resolve) => setTimeout(() => resolve([ { charge: 0 } ]), 70)) }) };
      }

      return db.collection(name);
    },
  } as unknown as Db;

  databases.hawk = fakeDb;
  const id = await startUsage(new ObjectId(), project);
  databases.hawk = db;
  const saved = await db.collection<AskAiCall>('askAiCalls').findOne({ _id: id! });

  expect(saved?.workspaceId).toEqual(workspace);
  expect(saved?.tierAtStart).toBeNull();
  expect(lastReport()).toBe('Ask AI usage tier lookup timed out');
});

test.each([
  { scenario: 'updates an existing start without waiting for acknowledgement', startCommitsFirst: true },
  { scenario: 'retries the terminal write once a late start commits', startCommitsFirst: false },
])('terminal write after start timeout $scenario', async ({ startCommitsFirst }) => {
  const workspace = new ObjectId();
  const project = (await db.collection('projects').insertOne({ workspaceId: workspace })).insertedId;
  const calls = db.collection<AskAiCall>('askAiCalls');
  let release!: () => void;
  let startWritten!: () => void;
  let terminalWritten!: (matchedCount: number) => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const start = new Promise<void>((resolve) => { startWritten = resolve; });
  const terminal = new Promise<number>((resolve) => { terminalWritten = resolve; });
  const fakeDb = {
    collection: (name: string) => name === 'askAiCalls'
      ? { updateOne: async (...args: Parameters<ReturnType<Db['collection']>['updateOne']>) => {
        if (args[2]?.upsert && !startCommitsFirst) {
          await gate;
        }
        const result = await db.collection('askAiCalls').updateOne(...args);

        if (args[2]?.upsert) {
          startWritten();
          await gate;
        } else {
          terminalWritten(result.matchedCount);
        }

        return result;
      } }
      : db.collection(name),
  } as unknown as Db;

  databases.hawk = fakeDb;
  const usage = new AskAiUsage({ userId: new ObjectId(), projectId: project, eventId: new ObjectId(), originalEventId: new ObjectId() });

  try {
    if (startCommitsFirst) {
      await start;
    }
    usage.observer.onUsage({ inputTokens: 10 });
    usage.finish('success');
    const id = await usage.ready;

    expect(id).not.toBeNull();
    expect(await terminal).toBe(startCommitsFirst ? 1 : 0);

    if (!startCommitsFirst) {
      expect(await calls.countDocuments()).toBe(0);
    }
    release();
    await start;

    if (!startCommitsFirst && id) {
      for (let n = 0; n < 100; n++) {
        const saved = await calls.findOne({ _id: id });

        if (saved?.outcome === 'success') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    expect(await calls.findOne({ _id: id! })).toMatchObject({
      outcome: 'success',
      inputTokens: 10,
      outputTokens: null,
    });
    expect(await calls.countDocuments()).toBe(1);
    expect((HawkCatcher.send as jest.Mock).mock.calls.map(([error]) => error.message)).toEqual(['Ask AI usage start timed out']);
  } finally {
    release();
    databases.hawk = db;
  }
});

test('usage without a database does not start', async () => {
  databases.hawk = null;
  expect(await startUsage(new ObjectId(), new ObjectId())).toBeNull();
  databases.hawk = db;
});

test('usage latches the first outcome and accepts later measurements', async () => {
  const user = new ObjectId();
  const workspace = new ObjectId();
  const project = (await db.collection('projects').insertOne({ workspaceId: workspace })).insertedId;

  await db.collection('workspaces').insertOne({ _id: workspace, tariffPlanId: null });
  const usage = new AskAiUsage({ userId: user, projectId: project, eventId: new ObjectId(), originalEventId: new ObjectId() });

  await usage.ready;
  usage.observer.onUsage({ inputTokens: 5 });
  usage.finish('interrupted');
  usage.finish('success');
  await new Promise((resolve) => setTimeout(resolve, 50));
  usage.observer.onUsage({ outputTokens: 7 });

  await new Promise((resolve) => setTimeout(resolve, 50));
  const saved = await db.collection<AskAiCall>('askAiCalls').findOne({});

  expect(saved?.outcome).toBe('interrupted');
  expect(saved?.inputTokens).toBe(5);
  expect(saved?.outputTokens).toBe(7);
});
