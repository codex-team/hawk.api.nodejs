import { Db, MongoClient, ObjectId } from 'mongodb';
import { AskAiCall, startAskAiCall, startAskAiProjectCall, writeAskAiStart, writeAskAiTerminal } from '../../../src/services/askAi/usage';

let client: MongoClient;
let db: Db;

beforeAll(async () => {
  client = await new MongoClient(process.env.MONGO_URL!).connect();
  db = client.db('askAiUsageTest');
});

afterAll(async () => {
  await db.dropDatabase();
  await client.close();
});

beforeEach(async () => {
  await db.collection('askAiCalls').deleteMany({});
  await db.collection('workspaces').deleteMany({});
  await db.collection('plans').deleteMany({});
  await db.collection('projects').deleteMany({});
});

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
  await writeAskAiTerminal(db, first._id, 'interrupted', { inputTokens: 100, outputTokens: 30 });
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
  await writeAskAiTerminal(db, new ObjectId(), 'success', { inputTokens: 10 });
  expect(await db.collection('askAiCalls').countDocuments()).toBe(0);
});

test('snapshots fresh plan charge, including a generated free plan id and unresolved charge', async () => {
  const user = new ObjectId();
  const workspace = new ObjectId();
  const free = (await db.collection('plans').insertOne({ monthlyCharge: 0 })).insertedId;
  const paid = (await db.collection('plans').insertOne({ monthlyCharge: 20 })).insertedId;

  await db.collection('workspaces').insertOne({ _id: workspace, tariffPlanId: free });
  const before = Date.now();
  const freeId = await startAskAiCall(db, user, workspace);
  const after = Date.now();

  await db.collection('workspaces').updateOne({ _id: workspace }, { $set: { tariffPlanId: paid } });
  const paidId = await startAskAiCall(db, user, workspace);

  await db.collection('workspaces').updateOne({ _id: workspace }, { $set: { tariffPlanId: new ObjectId() } });
  const unknownId = await startAskAiCall(db, user, workspace);
  const invalid = (await db.collection('plans').insertOne({ monthlyCharge: -1 })).insertedId;

  await db.collection('workspaces').updateOne({ _id: workspace }, { $set: { tariffPlanId: invalid } });
  const invalidId = await startAskAiCall(db, user, workspace);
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
    const id = await startAskAiProjectCall(fakeDb, user, new ObjectId());

    expect(id).not.toBeNull();
    expect(updateOne).toHaveBeenCalledWith({ _id: id }, {
      $setOnInsert: expect.objectContaining({ startedAt, workspaceId: workspace, tierAtStart: 'paid' }),
    }, { upsert: true });
  } finally {
    jest.useRealTimers();
  }
});

test('a plan upgrade while the start write waits does not change the snapshot', async () => {
  const workspace = new ObjectId();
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
  const pending = startAskAiCall(fakeDb, new ObjectId(), workspace);

  await entered;
  await db.collection('workspaces').updateOne({ _id: workspace }, { $set: { tariffPlanId: paid } });
  release();
  const first = await pending;
  const second = await startAskAiCall(db, new ObjectId(), workspace);
  const calls = await db.collection<AskAiCall>('askAiCalls').find({}).toArray();

  expect(calls.find((item) => item._id.equals(first!))?.tierAtStart).toBe('free');
  expect(calls.find((item) => item._id.equals(second!))?.tierAtStart).toBe('paid');
});

test('lookup timeout records null tier within the shared deadline', async () => {
  const user = new ObjectId();
  const workspace = new ObjectId();
  const fakeDb = {
    collection: (name: string) => name === 'workspaces'
      ? { aggregate: () => ({ toArray: () => new Promise(() => undefined) }) }
      : db.collection(name),
  } as unknown as Db;
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const started = Date.now();
  const id = await startAskAiCall(fakeDb, user, workspace);

  expect(Date.now() - started).toBeLessThan(400);
  expect(id).not.toBeNull();
  expect((await db.collection<AskAiCall>('askAiCalls').findOne({ _id: id! }))?.tierAtStart).toBeNull();
  log.mockRestore();
});

test('resolves stored project workspace and normalizes its string representation', async () => {
  const user = new ObjectId();
  const workspace = new ObjectId();
  const projects = db.collection('projects');
  const project = (await projects.insertOne({ workspaceId: workspace })).insertedId;
  const stringProject = (await projects.insertOne({ workspaceId: workspace.toHexString() })).insertedId;

  for (const projectId of [project, stringProject]) {
    const id = await startAskAiProjectCall(db, user, projectId);
    const saved = await db.collection<AskAiCall>('askAiCalls').findOne({ _id: id! });

    expect(saved?.workspaceId).toEqual(workspace);
    expect(saved?.userId).toEqual(user);
    expect(saved?.tierAtStart).toBeNull();
  }
});

test('known workspace bypasses project lookup', async () => {
  const workspace = new ObjectId();
  const fakeDb = {
    collection: (name: string) => {
      if (name === 'projects') {
        throw new Error('unexpected project lookup');
      }

      return db.collection(name);
    },
  } as unknown as Db;
  const id = await startAskAiProjectCall(fakeDb, new ObjectId(), new ObjectId(), workspace);

  expect((await db.collection<AskAiCall>('askAiCalls').findOne({ _id: id! }))?.workspaceId).toEqual(workspace);
});

test('missing or invalid project workspace skips recording', async () => {
  const invalid = (await db.collection('projects').insertOne({ workspaceId: 'invalid' })).insertedId;
  const missing = (await db.collection('projects').insertOne({})).insertedId;

  for (const project of [new ObjectId(), missing, invalid]) {
    expect(await startAskAiProjectCall(db, new ObjectId(), project)).toBeNull();
  }
  expect(await db.collection('askAiCalls').countDocuments()).toBe(0);
});

test.each(['failure', 'timeout'])('project lookup %s skips recording without leaking errors', async (mode) => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const fakeDb = {
    collection: (name: string) => name === 'projects'
      ? { findOne: () => mode === 'failure' ? Promise.reject(new Error('private data')) : new Promise(() => undefined) }
      : db.collection(name),
  } as unknown as Db;

  expect(await startAskAiProjectCall(fakeDb, new ObjectId(), new ObjectId())).toBeNull();
  expect(await db.collection('askAiCalls').countDocuments()).toBe(0);
  expect(log).toHaveBeenCalledWith(`Ask AI accounting workspace lookup ${mode === 'failure' ? 'failed' : 'timed out'}`);
  log.mockRestore();
});

test('project and tier lookups share the attribution deadline', async () => {
  const workspace = new ObjectId();
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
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
  const id = await startAskAiProjectCall(fakeDb, new ObjectId(), new ObjectId());
  const saved = await db.collection<AskAiCall>('askAiCalls').findOne({ _id: id! });

  expect(saved?.workspaceId).toEqual(workspace);
  expect(saved?.tierAtStart).toBeNull();
  expect(log).toHaveBeenCalledWith('Ask AI accounting tier lookup timed out');
  log.mockRestore();
});

test('late unacknowledged start remains pending', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fakeDb = {
    collection: (name: string) => name === 'askAiCalls'
      ? { updateOne: async (...args: Parameters<ReturnType<Db['collection']>['updateOne']>) => {
        await gate;
        return db.collection('askAiCalls').updateOne(...args);
      } }
      : db.collection(name),
  } as unknown as Db;
  const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const id = await startAskAiCall(fakeDb, new ObjectId(), new ObjectId());

  expect(id).toBeNull();
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const saved = await db.collection<AskAiCall>('askAiCalls').findOne({});

  expect(saved?.outcome).toBeNull();
  expect(saved?.inputTokens).toBeNull();
  expect(saved?.outputTokens).toBeNull();
  expect(await db.collection('askAiCalls').countDocuments()).toBe(1);
  log.mockRestore();
});
