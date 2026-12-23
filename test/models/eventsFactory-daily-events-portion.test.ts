/**
 * @jest-environment @shelf/jest-mongodb/lib/environment
 */
import '../../src/env-test';
import { Db, Document, MongoClient, ObjectId } from 'mongodb';
import { databases } from '../../src/mongo';

jest.mock('../../src/mongo', () => ({ databases: {} }));
jest.mock('../../src/redisHelper', () => ({
  __esModule: true,
  default: { getInstance: (): object => ({}) },
}));

jest.mock('../../src/services/chartDataService', () => ({
  __esModule: true,
  default: jest.fn(),
}));

jest.mock('../../src/dataLoaders', () => ({
  createProjectEventsByIdLoader: (): object => ({ load: jest.fn() }),
}));

const mongo = require('../../src/mongo');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const EventsFactory = require('../../src/models/eventsFactory');

declare const __MONGO_URI__: string;

interface EventsPortion {
  dailyEvents: Document[];
  nextCursor: Document | null;
}

interface DailyEventsFactory {
  findDailyEventsPortion: (
    limit: number,
    cursor: Record<string, unknown> | null,
    sort: string,
    filters?: object,
    search?: string,
    release?: string
  ) => Promise<EventsPortion>;
}
const projectId = new ObjectId();
const day = Math.floor(Date.now() / 86400000) * 86400;
const olderDay = day - 86400;
const oid = (n: number): ObjectId => new ObjectId(n.toString(16).padStart(24, '0'));
const hex = (n: number): string => oid(n).toHexString();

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

describe('EventsFactory daily events portion', () => {
  let client: MongoClient;
  let db: Db;
  let factory: DailyEventsFactory;

  beforeAll(async () => {
    client = await new MongoClient(__MONGO_URI__).connect();
    db = client.db(`daily_${projectId}`);
    mongo.databases.events = db;
    await db.collection(`events:${projectId}`).insertMany(Array.from({ length: 7 }, (_, i) => {
      const n = i + 1;

      return {
        _id: oid(n),
        groupHash: `group${n}`,
        totalCount: 7,
        usersAffected: 3,
        timestamp: olderDay + 42,
        payload: { title: `Original ${n}`, release: n === 4 ? '$deployment' : n === 1 ? 'v1' : 'other' },
      };
    }));
    await db.collection(`repetitions:${projectId}`).insertMany([
      { _id: oid(101), groupHash: 'group3', timestamp: olderDay + 100, delta: JSON.stringify({ title: ['Original 3', 'Previous 3'] }) },
      { _id: oid(102), groupHash: 'group3', timestamp: day + 100, delta: JSON.stringify({ title: ['Original 3', 'Latest 3'] }) },
      { _id: oid(103), groupHash: 'group6', timestamp: day + 101, delta: JSON.stringify({ title: ['Original 6', 'Later 6'] }) },
    ]);
    await db.collection(`dailyEvents:${projectId}`).insertMany([
      ...Array.from({ length: 7 }, (_, i) => daily(i + 1, i === 2 ? { repetition: 101, count: 6, affectedUsers: 2 } : {})),
      daily(3, { repetition: 102, date: day, count: 1, affectedUsers: 1 }),
      daily(6, { repetition: 103, date: day, count: 1, affectedUsers: 0 }),
    ]);
    factory = new EventsFactory(projectId.toString());
  });

  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  test.each([
    ['$deployment', [204]],
    ['v1', [201]],
  ])('matches the release label %s literally', async (release, expected) => {
    const { dailyEvents } = await factory.findDailyEventsPortion(50, null, 'BY_DATE', {}, '', release);

    expect(dailyEvents.map((row: Document) => row.id)).toEqual(expected.map(hex));
  });

  test.each([
    ['BY_DATE', [303, 302, 301, 207, 206, 205, 204, 202, 201]],
    ['BY_COUNT', [303, 302, 301, 207, 206, 205, 204, 202, 201]],
    ['BY_AFFECTED_USERS', [302, 303, 301, 207, 206, 205, 204, 202, 201]],
  ])('%s keeps daily counts and order and continues from a legacy integer cursor', async (sort, order) => {
    const first = await factory.findDailyEventsPortion(2, null, sort);
    const cursor = JSON.parse(JSON.stringify(first.nextCursor));

    expect(Number.isInteger(cursor.sortValueBoundary)).toBe(true);
    const second = await factory.findDailyEventsPortion(50, cursor, sort);

    expect([...first.dailyEvents, ...second.dailyEvents].map((row: Document) => row.id)).toEqual(order.map(hex));
    const groupDays = [...first.dailyEvents, ...second.dailyEvents].filter((row: Document) => String(row.event.originalEventId) === hex(3));

    expect(groupDays.map((row: Document) => [row.count, row.affectedUsers, row.groupingTimestamp])).toEqual([[1, 1, day], [6, 2, olderDay]]);
    expect(second.nextCursor).toBeNull();
  });
});
