/**
 * @jest-environment @shelf/jest-mongodb/lib/environment
 */
import '../../src/env-test';
import { graphql } from 'graphql';
import { Db, Document, MongoClient, ObjectId } from 'mongodb';
import schema from '../../src/schema';

jest.mock('../../src/mongo', () => ({ databases: {} }));
jest.mock('../../src/integrations/github/service', () => require('../__mocks__/github-service'));
jest.mock('../../src/services/askAi', () => ({}));
jest.mock('../../src/redisHelper', () => ({ __esModule: true, default: { getInstance: () => ({}) } }));

const mongo = require('../../src/mongo');
const { createImpactScoreIndexes } = require('../../src/utils/impactScoreIndexes');

declare const __MONGO_URI__: string;
const projectId = new ObjectId();
const workspaceId = new ObjectId();
const groupCollection = `events:${projectId}`;
const repetitionCollection = `repetitions:${projectId}`;
const dailyCollection = `dailyEvents:${projectId}`;
const day = Math.floor(Date.now() / 86400000) * 86400;
const olderDay = day - 86400;
const oid = (n: number): ObjectId => new ObjectId(n.toString(16).padStart(24, '0'));
const hex = (n: number): string => oid(n).toHexString();
const scores = [0, 0.41, 0.42, 0.42, 0.42, 1, undefined];
const member = 'member';
const unassigned = '__filter_unassigned__';
const anyAssignee = '__filter_any_assignee__';

const occurrence = 'id originalEventId timestamp payload { title release }';
const pageQuery = `query($sort: EventsSortOrder, $limit: Int! = 50, $cursor: DailyEventsCursorInput,
                         $filters: EventsFiltersInput, $release: String, $assignee: ID, $search: String,
                         $projectId: ID! = "${projectId}") {
  project(projectId: $projectId) {
    dailyEventsPortion(sort: $sort, limit: $limit, nextCursor: $cursor, filters: $filters,
                       release: $release, assignee: $assignee, search: $search) {
      dailyEvents { id count affectedUsers groupingTimestamp event { ${occurrence} } }
      nextCursor { groupingTimestampBoundary sortValueBoundary idBoundary }
    }
  }
}`;

function context(userId: string | null = member) {
  return {
    user: { id: userId },
    factories: {
      projectsFactory: { findById: async (id: string) => ({ _id: new ObjectId(id), workspaceId }) },
      workspacesFactory: { findById: async () => ({ getMemberInfo: async (id: string) => id === member ? {} : null }) },
    },
  };
}

async function run(source: string, variableValues: Document = {}, userId: string | null = member) {
  return graphql({ schema, source, variableValues, contextValue: context(userId) });
}

type Page = { dailyEvents: Document[]; nextCursor: Document | null };

/** Commands sent to the database since the last reset, cleared by each test that counts them */
const commands: Document[] = [];

const reads = (name: string): Document[] => commands.filter(command => command.find === name);

const aggregations = (name: string): Document[] => commands.filter(command => command.aggregate === name);

async function page(variableValues: Document): Promise<Page> {
  const result = await run(pageQuery, variableValues);

  expect(result.errors).toBeUndefined();

  return (result.data?.project as Document).dailyEventsPortion;
}

function group(n: number, score: number | undefined, fields: Document = {}) {
  return {
    _id: oid(n),
    groupHash: `group${n}`,
    totalCount: 7,
    usersAffected: 3,
    timestamp: olderDay + 42,
    ...(score === undefined ? {} : { impactScore: { score, runAt: 123 } }),
    payload: { title: `Original ${n}`, release: 'other' },
    ...fields,
  };
}

function daily(n: number, { count = 1, affectedUsers = 1, date = olderDay, repetition = n }: {
  count?: number; affectedUsers?: number; date?: number; repetition?: number;
} = {}) {
  return {
    _id: oid(repetition + 200),
    groupHash: `group${n}`,
    groupingTimestamp: date,
    lastRepetitionId: oid(repetition),
    lastRepetitionTime: date + repetition,
    count,
    affectedUsers,
  };
}

const directions = [
  { sort: 'BY_IMPACT_SCORE_DESC', index: 'impactScoreDescAndId', order: [6, 3, 4, 5, 2, 1] },
  { sort: 'BY_IMPACT_SCORE_ASC', index: 'impactScoreAscAndId', order: [1, 2, 3, 4, 5, 6] },
];

const filters = [
  { args: { filters: { starred: true, resolved: false, ignored: false } }, matches: [1, 2, 3] },
  { args: { release: '42' }, matches: [1, 3, 5] },
  { args: { assignee: 'alice' }, matches: [2, 3] },
  { args: { assignee: unassigned }, matches: [1, 4, 5] },
  { args: { assignee: anyAssignee }, matches: [2, 3, 6] },
  { args: { filters: { starred: true }, assignee: 'alice', release: '42', search: 'needle' }, matches: [3] },
];

describe('Project resolver dailyEventsPortion', () => {
  let client: MongoClient;
  let db: Db;

  beforeAll(async () => {
    client = await new MongoClient(__MONGO_URI__, { monitorCommands: true }).connect();
    db = client.db(`impact_score_${projectId}`);
    mongo.databases.events = db;
    client.on('commandStarted', ({ commandName, command }) => {
      if (commandName === 'find' || commandName === 'aggregate') {
        commands.push(command);
      }
    });
    await db.collection(groupCollection).insertMany(scores.map((score, i) => {
      const n = i + 1;
      const title = n === 1 ? 'Needle [literal]' : `Original ${n}`;

      return group(n, score, {
        payload: {
          title,
          release: n === 1 ? 42 : [3, 5].includes(n) ? '42' : 'other',
          ...(n === 3 ? { backtrace: [{ file: '/needle.js' }] } : {}),
          ...(n === 4 ? { context: '{"needle":true}' } : {}),
          ...(n === 5 ? { addons: '{"needle":true}' } : {}),
        },
        ...(n <= 5 ? {
          marks: {
            starred: { timestamp: day },
            ...(n === 4 ? { resolved: { timestamp: day } } : {}),
            ...(n === 5 ? { ignored: { timestamp: day } } : {}),
          },
        } : {}),
        ...(n >= 2 ? { assignee: [null, 'alice', 'alice', null, '', 'bob', null][i] } : {}),
      });
    }));
    const repetitions = db.collection(repetitionCollection);

    await repetitions.createIndex({ groupHash: 1, _id: -1 }, { name: 'groupHashAndId' });
    await repetitions.insertMany([
      { _id: oid(101), groupHash: 'group3', timestamp: olderDay + 100, delta: JSON.stringify({ title: ['Original 3', 'Previous 3'] }) },
      { _id: oid(102), groupHash: 'group3', timestamp: day + 100, delta: JSON.stringify({ title: ['Original 3', 'Latest 3'], release: ['42', 'later'] }), impactScore: { score: 0.99, runAt: 1 } },
      { _id: oid(103), groupHash: 'group6', timestamp: day + 101, delta: JSON.stringify({ title: ['Original 6', 'Later-only needle'] }) },
    ]);
    await db.collection(dailyCollection).insertMany([
      ...scores.map((_, i) => daily(i + 1, i === 2 ? { repetition: 101, count: 6, affectedUsers: 2 } : {})),
      daily(3, { repetition: 102, date: day, count: 1, affectedUsers: 1 }),
      daily(6, { repetition: 103, date: day, count: 1, affectedUsers: 0 }),
    ]);
    await createImpactScoreIndexes(db.collection(groupCollection));
  });

  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  test.each([null, 'nonmember'])('event lists disclose nothing to %p in any order', async (user) => {
    for (const sort of ['BY_DATE', 'BY_IMPACT_SCORE_DESC', 'BY_IMPACT_SCORE_ASC']) {
      commands.length = 0;
      const result = await run(pageQuery, { sort }, user);

      expect(result.data).toEqual({ project: null });
      expect(result.errors?.[0].extensions.code).toBe(user ? 'FORBIDDEN' : 'UNAUTHENTICATED');
      expect(commands).toHaveLength(0);
    }
  });

  test.each([
    ['BY_DATE', 1, 'invalid', 'Invalid event cursor ID'],
    ['BY_IMPACT_SCORE_ASC', 0.42, 'invalid', 'Invalid event cursor ID'],
    ['BY_DATE', 1.5, hex(201), 'signed 32-bit integer'],
    ['BY_COUNT', 2147483648, hex(201), 'signed 32-bit integer'],
    ['BY_AFFECTED_USERS', -2147483649, hex(201), 'signed 32-bit integer'],
    ['BY_IMPACT_SCORE_ASC', 1.01, hex(1), '[0, 1]'],
    ['BY_IMPACT_SCORE_DESC', -0.01, hex(1), '[0, 1]'],
  ])('rejects invalid %s boundary %p and ID %s', async (sort, sortValueBoundary, idBoundary, message) => {
    const result = await run(pageQuery, { sort, cursor: { groupingTimestampBoundary: olderDay, sortValueBoundary, idBoundary } });

    expect(result.data?.project).toEqual({ dailyEventsPortion: null });
    expect(result.errors?.[0].message).toContain(message);
    expect(result.errors?.[0].extensions.code).toBe('BAD_USER_INPUT');
  });


  describe('daily orders', () => {
    const scoreQuery = pageQuery.replace(`event { ${occurrence} }`, 'event { id originalEventId impactScore payload { title release } }');

    const dailyRows = async (source: string, args: Document): Promise<Document[]> => {
      const result = await run(source, { sort: 'BY_DATE', ...args });

      expect(result.errors).toBeUndefined();

      return (result.data?.project as Document).dailyEventsPortion.dailyEvents;
    };

    test('daily rows show the group impact score and retain each occurrence', async () => {
      expect((await dailyRows(scoreQuery, {})).map((row: Document) => row.event)).toEqual([
        { id: hex(103), originalEventId: hex(6), impactScore: 1, payload: { title: 'Later-only needle', release: 'other' } },
        { id: hex(102), originalEventId: hex(3), impactScore: 0.42, payload: { title: 'Latest 3', release: 'later' } },
        { id: hex(101), originalEventId: hex(3), impactScore: 0.42, payload: { title: 'Previous 3', release: '42' } },
        { id: hex(7), originalEventId: hex(7), impactScore: null, payload: { title: 'Original 7', release: 'other' } },
        { id: hex(6), originalEventId: hex(6), impactScore: 1, payload: { title: 'Original 6', release: 'other' } },
        { id: hex(5), originalEventId: hex(5), impactScore: 0.42, payload: { title: 'Original 5', release: '42' } },
        { id: hex(4), originalEventId: hex(4), impactScore: 0.42, payload: { title: 'Original 4', release: 'other' } },
        { id: hex(2), originalEventId: hex(2), impactScore: 0.41, payload: { title: 'Original 2', release: 'other' } },
        { id: hex(1), originalEventId: hex(1), impactScore: 0, payload: { title: 'Needle [literal]', release: '42' } },
      ]);
    });

    test('release-filtered daily rows keep the group score and the occurrence payload', async () => {
      expect((await dailyRows(scoreQuery, { release: '42' })).map((row: Document) => [ row.event.id, row.event.impactScore, row.event.payload.release ])).toEqual([
        [ hex(102), 0.42, 'later' ],
        [ hex(101), 0.42, '42' ],
        [ hex(5), 0.42, '42' ],
        [ hex(1), 0, '42' ],
      ]);
    });

    test('existing selection works without requesting the impact score', async () => {
      expect((await dailyRows(pageQuery, { limit: 1 })).map((row: Document) => row.event)).toEqual([
        { id: hex(103), originalEventId: hex(6), timestamp: day + 101, payload: { title: 'Later-only needle', release: 'other' } },
      ]);
    });
  });

  describe('impact score orders', () => {
    test.each(directions)('$sort uses exact scores, group totals and the latest occurrence only', async ({ sort, order }) => {
      commands.length = 0;
      const { dailyEvents, nextCursor } = await page({ sort });

      expect(nextCursor).toBeNull();
      expect(dailyEvents.map((row: Document) => row.id)).toEqual(order.map(hex));
      expect(dailyEvents.find((row: Document) => row.id === hex(3))).toMatchObject({
        id: hex(3), count: 7, affectedUsers: 3, groupingTimestamp: day + 100,
        event: { id: hex(102), originalEventId: hex(3), payload: { title: 'Latest 3' } },
      });
      expect(dailyEvents.find((row: Document) => row.id === hex(1))).toMatchObject({
        id: hex(1), event: { id: hex(1), originalEventId: hex(1) },
      });
      expect(aggregations(groupCollection)).toHaveLength(1);
      expect(reads(repetitionCollection)).toHaveLength(0);
      const lookup = aggregations(groupCollection)[0].pipeline.find((stage: Document) => stage.$lookup).$lookup;
      const plan = await db.command({
        explain: { aggregate: repetitionCollection, pipeline: lookup.pipeline, cursor: {}, let: { groupHash: 'group3' } },
        verbosity: 'executionStats',
      });

      expect(planStages(plan.queryPlanner.winningPlan)).toContainEqual(expect.objectContaining({ stage: 'IXSCAN', indexName: 'groupHashAndId' }));
      expect(planStages(plan.queryPlanner.winningPlan).map(stage => stage.stage)).not.toContain('SORT');
      expect(plan.executionStats.totalKeysExamined).toBe(1);
    });

    test.each(filters)('impact score and daily modes agree on the group predicates $args', async ({ args, matches }) => {
      // The group without a score is skipped by impact score orders only.
      const ids = ({ dailyEvents }: Page) => [...new Set(dailyEvents
        .filter(row => row.event.originalEventId !== hex(7))
        .map(row => row.event.originalEventId))].sort();

      expect(ids(await page({ ...args, sort: 'BY_DATE' }))).toEqual(matches.map(hex));
      expect(ids(await page({ ...args, sort: 'BY_IMPACT_SCORE_DESC' }))).toEqual(matches.map(hex));
    });

    test('impact score orders only search the original title, backtrace, context and addons', async () => {
      const { dailyEvents } = await page({ sort: 'BY_IMPACT_SCORE_DESC', search: 'NEEDLE' });

      expect(dailyEvents.map((row: Document) => row.id)).toEqual([3, 4, 5, 1].map(hex));
      expect((await page({ sort: 'BY_IMPACT_SCORE_DESC', search: '[literal]' })).dailyEvents.map((row: Document) => row.id)).toEqual([hex(1)]);
      expect((await page({ sort: 'BY_DATE', search: 'Later-only' })).dailyEvents[0].event.id).toBe(hex(103));
      expect(await page({ sort: 'BY_IMPACT_SCORE_DESC', search: 'Later-only' })).toEqual({ dailyEvents: [], nextCursor: null });
    });

    test.each(directions)('$sort resumes inclusively at exact fractional scores and at tied IDs', async ({ sort, order }) => {
      let cursor: Document | null = null;
      const ids: string[] = [];

      for (const [index, n] of order.entries()) {
        const next: Page = await page({ sort, limit: 1, cursor });
        const lookahead = order[index + 1];

        expect(next.dailyEvents).toHaveLength(1);
        expect(next.dailyEvents[0].id).toBe(hex(n));
        ids.push(next.dailyEvents[0].id);
        expect(next.nextCursor).toEqual(lookahead === undefined ? null : {
          groupingTimestampBoundary: 0, sortValueBoundary: scores[lookahead - 1], idBoundary: hex(lookahead),
        });
        cursor = next.nextCursor && { ...next.nextCursor, groupingTimestampBoundary: day };
      }
      expect(new Set(ids).size).toBe(order.length);
    });

    test.each(directions)('$sort uses only matches for sparse pages and leaves empty lists terminal', async ({ sort, order }) => {
      const matches = order.filter(n => [1, 3, 5].includes(n));
      const first = await page({ sort, limit: 2, release: '42' });
      const second = await page({ sort, limit: 2, release: '42', cursor: first.nextCursor });

      expect(first.dailyEvents.map((row: Document) => row.id)).toEqual(matches.slice(0, 2).map(hex));
      expect(first.nextCursor).toMatchObject({ idBoundary: hex(matches[2]) });
      expect(second.dailyEvents.map((row: Document) => row.id)).toEqual([hex(matches[2])]);
      expect(second.nextCursor).toBeNull();
      expect(await page({ sort, search: 'no match' })).toEqual({ dailyEvents: [], nextCursor: null });
    });

    test('pages in both impact score orders when an older replica created the collection after migration', async () => {
      const rolloutProjectId = new ObjectId();
      const groups = db.collection(`events:${rolloutProjectId}`);

      await groups.insertMany([group(1, 0), group(2, 0.42), group(3, 0.42), group(4, 1), group(5, undefined)]);
      for (const [sort, order] of [
        ['BY_IMPACT_SCORE_DESC', [4, 2, 3, 1]], ['BY_IMPACT_SCORE_ASC', [1, 2, 3, 4]],
      ] as const) {
        const args = { sort, projectId: rolloutProjectId.toHexString(), limit: 2 };
        const first = await page(args);

        expect(first.nextCursor).toMatchObject({ sortValueBoundary: 0.42, idBoundary: hex(3) });
        const second = await page({ ...args, cursor: first.nextCursor });

        expect([...first.dailyEvents, ...second.dailyEvents].map(row => row.id)).toEqual(order.map(hex));
        expect(second.nextCursor).toBeNull();
      }
      expect((await groups.indexes()).map(({ name }) => name)).toEqual(['_id_']);
    });

    function planStages(value: unknown): Document[] {
      if (!value || typeof value !== 'object') {
        return [];
      }
      const result = Object.values(value).flatMap(planStages);

      return 'stage' in value ? [value, ...result] : result;
    }

    describe('impact score query plans', () => {
      const planProjectId = new ObjectId();
      const planGroups = `events:${planProjectId}`;
      const planRepetitions = `repetitions:${planProjectId}`;
      const groupCount = 4096;

      beforeAll(async () => {
        const collection = db.collection(planGroups);

        await collection.insertMany(Array.from({ length: groupCount }, (_, index) => {
          const n = 1000 + index;

          return group(n, index < groupCount / 2 ? 0.42 : (index % 10) / 10, {
            marks: { starred: {} },
            payload: { title: 'Needle fixture', release: 42 },
            ...(Math.floor(index / 10) % 2 ? { assignee: 'alice' } : {}),
          });
        }));
        // Include an unscored group, which plans should skip via index bounds.
        await collection.insertOne(group(1, undefined));
        await collection.createIndexes([
          { name: 'groupHashUnique', key: { groupHash: 1 }, unique: true },
          { name: 'payloadRelease', key: { 'payload.release': 1 }, sparse: true },
          { name: 'timestamp', key: { timestamp: 1 }, sparse: true },
        ]);
        await createImpactScoreIndexes(collection);
      });

      test('reads a maximum-size page with one request', async () => {
        commands.length = 0;
        const { dailyEvents, nextCursor } = await page({ projectId: planProjectId.toHexString(), sort: 'BY_IMPACT_SCORE_ASC', limit: 100 });

        expect(dailyEvents).toHaveLength(100);
        expect(nextCursor).not.toBeNull();
        expect(aggregations(planGroups)).toHaveLength(1);
        expect(reads(planRepetitions)).toHaveLength(0);
      });

      test.each(directions)('$sort uses index order for full, empty and deep tied pages with each filter', async ({ sort, index }) => {
        const limit = 8;
        const fullPages = [
          {}, { filters: { starred: true } }, { release: '42' }, { assignee: 'alice' }, { assignee: unassigned },
          { assignee: anyAssignee }, { search: 'needle' }, ...filters.slice(-1).map(({ args }) => args),
          { cursor: { groupingTimestampBoundary: 0, sortValueBoundary: 0.42, idBoundary: hex(2900) }, search: 'needle' },
        ];
        const emptyPages = [
          { filters: { starred: false } }, { release: 'no-match' }, { assignee: 'no-match' }, { search: 'no-match' },
        ];

        for (const { args, empty } of [
          ...fullPages.map(args => ({ args, empty: false })),
          ...emptyPages.map(args => ({ args, empty: true })),
        ]) {
          commands.length = 0;
          const { dailyEvents, nextCursor } = await page({ projectId: planProjectId.toHexString(), sort, limit, ...args });
          const [ match, orderBy, limitStage ] = aggregations(planGroups)[0].pipeline;

          expect(limitStage).toEqual({ $limit: limit + 1 });
          expect(dailyEvents).toHaveLength(empty ? 0 : limit);
          expect(nextCursor === null).toBe(empty);
          expect(aggregations(planGroups)).toHaveLength(1);
          expect(reads(planRepetitions)).toHaveLength(0);
          const plan = await db.command({
            explain: { aggregate: planGroups, pipeline: [ match, orderBy, limitStage ], cursor: {} },
            verbosity: 'executionStats',
          });
          const stages = planStages(plan.queryPlanner.winningPlan);
          const { nReturned, totalKeysExamined } = plan.executionStats;

          expect(stages).toContainEqual(expect.objectContaining({ stage: 'IXSCAN', indexName: index }));
          expect(stages.map(stage => stage.stage)).not.toContain('SORT');
          expect(stages.map(stage => stage.stage)).not.toContain('COLLSCAN');
          expect(nReturned).toBe(empty ? 0 : limit + 1);
          if (empty) {
            expect(totalKeysExamined).toBe(groupCount);
          } else if ('cursor' in args) {
            expect(dailyEvents[0].id).toBe(hex(2900));
            expect(totalKeysExamined).toBeLessThanOrEqual(nReturned + 1);
          } else {
            // Every predicate matches all groups or alternates over their ordered keys.
            expect(totalKeysExamined).toBeLessThanOrEqual(nReturned * 2);
          }
        }
      });
    });
  });
});
