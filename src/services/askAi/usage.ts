import { Db, ObjectId } from 'mongodb';

export type AskAiOutcome = 'success' | 'failure' | 'interrupted' | 'cached';
export type AskAiTier = 'free' | 'paid' | null;

export interface AskAiUsage {
  inputTokens?: number | null;
  outputTokens?: number | null;
}

export interface AskAiCall {
  _id: ObjectId;
  userId: ObjectId;
  workspaceId: ObjectId;
  startedAt: Date;
  tierAtStart: AskAiTier;
  outcome: AskAiOutcome | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

/**
 * Apply a deadline without cancelling the underlying operation.
 *
 * @typeParam T - Operation result.
 * @param operation - Operation name used in failure logs.
 * @param work - In-flight promise.
 * @param milliseconds - Remaining time budget in milliseconds.
 * @returns The result, or undefined on failure or timeout.
 */
async function bounded<T>(operation: string, work: Promise<T>, milliseconds: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          console.error(`Ask AI accounting ${operation} timed out`);
          resolve(undefined);
        }, Math.max(0, milliseconds));
      }),
    ]);
  } catch {
    console.error(`Ask AI accounting ${operation} failed`);

    return undefined;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Read the current plan assignment and charge in one query.
 *
 * @param db - Hawk database.
 * @param workspaceId - Workspace whose tier is being recorded.
 * @returns The tier, or null if its charge is unavailable or invalid.
 */
async function lookupTier(db: Db, workspaceId: ObjectId): Promise<AskAiTier> {
  const [ workspace ] = await db.collection('workspaces').aggregate<{ charge?: unknown }>([
    { $match: { _id: workspaceId } },
    {
      $lookup: {
        from: 'plans',
        localField: 'tariffPlanId',
        foreignField: '_id',
        as: 'plan',
      },
    },
    { $project: { charge: { $arrayElemAt: ['$plan.monthlyCharge', 0] } } },
  ])
    .toArray();
  const charge = workspace?.charge;

  if (typeof charge !== 'number' || !Number.isFinite(charge) || charge < 0) {
    return null;
  }

  return charge === 0 ? 'free' : 'paid';
}

/**
 * Persist a start without overwriting an existing invocation.
 *
 * @param db - Hawk database.
 * @param call - Initial call record, including its stable invocation ID.
 * @returns A promise that resolves when the write is acknowledged.
 * @throws If the write fails or is not acknowledged.
 */
export async function writeAskAiStart(db: Db, call: AskAiCall): Promise<void> {
  const result = await db.collection<AskAiCall>('askAiCalls').updateOne(
    { _id: call._id },
    { $setOnInsert: call },
    { upsert: true }
  );

  if (!result.acknowledged) {
    throw new Error('Ask AI start was not acknowledged');
  }
}

/**
 * Fill unset terminal fields without creating a missing start.
 *
 * @param db - Hawk database.
 * @param id - Invocation ID of the recorded start.
 * @param outcome - First terminal outcome observed by the caller.
 * @param usage - Final provider token counts, if available.
 * @returns A promise that resolves when the update completes.
 * @throws If the database update fails.
 */
export async function writeAskAiTerminal(
  db: Db, id: ObjectId, outcome: AskAiOutcome, usage: AskAiUsage
): Promise<void> {
  const valid = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

  await db.collection<AskAiCall>('askAiCalls').updateOne({ _id: id }, [
    {
      $set: {
        outcome: { $ifNull: ['$outcome', outcome] },
        inputTokens: { $ifNull: ['$inputTokens', valid(usage.inputTokens)] },
        outputTokens: { $ifNull: ['$outputTokens', valid(usage.outputTokens)] },
      },
    },
  ]);
}

/**
 * Use one deadline for attribution and start persistence.
 *
 * @param db - Hawk database.
 * @param userId - Authenticated actor ID.
 * @param resolveWorkspace - Resolves the workspace within the attribution budget.
 * @returns The acknowledged invocation ID, or null if no start could be recorded.
 */
async function startCall(
  db: Db, userId: ObjectId, resolveWorkspace: () => Promise<ObjectId | null>
): Promise<ObjectId | null> {
  const start = Date.now();
  const id = new ObjectId();
  const deadline = start + 250;
  const attributionDeadline = start + 100;
  const workspaceId = await bounded('workspace lookup', resolveWorkspace(), attributionDeadline - Date.now());

  if (!workspaceId) {
    return null;
  }

  const remaining = attributionDeadline - Date.now();
  const tier = remaining > 0 ? await bounded('tier lookup', lookupTier(db, workspaceId), remaining) : null;
  const call: AskAiCall = {
    _id: id,
    userId,
    workspaceId,
    startedAt: new Date(start),
    tierAtStart: tier ?? null,
    outcome: null,
    inputTokens: null,
    outputTokens: null,
  };
  const result = await bounded('start', writeAskAiStart(db, call).then(() => true), deadline - Date.now());

  return result === true ? id : null;
}

/**
 * Record a start for an already resolved workspace.
 *
 * @param db - Hawk database.
 * @param userId - Authenticated actor ID.
 * @param workspaceId - Already resolved workspace ID.
 * @returns The acknowledged invocation ID, or null if no start could be recorded.
 */
export async function startAskAiCall(db: Db, userId: ObjectId, workspaceId: ObjectId): Promise<ObjectId | null> {
  return startCall(db, userId, async () => workspaceId);
}

/**
 * Resolve attribution and record a project suggestion start.
 *
 * @param db - Hawk database.
 * @param userId - Authenticated actor ID.
 * @param projectId - ID of the stored project.
 * @param knownWorkspaceId - Workspace supplied by the caller, when already resolved.
 * @returns The acknowledged invocation ID, or null if no start could be recorded.
 */
export async function startAskAiProjectCall(
  db: Db, userId: ObjectId, projectId: ObjectId, knownWorkspaceId?: ObjectId
): Promise<ObjectId | null> {
  return startCall(db, userId, async () => {
    const value: unknown = knownWorkspaceId ?? (await db.collection('projects').findOne(
      { _id: projectId }, {
        projection: {
          _id: 0,
          workspaceId: 1,
        },
      }
    ))?.workspaceId;

    if (value instanceof ObjectId) {
      return value;
    }

    return typeof value === 'string' && /^[a-f\d]{24}$/i.test(value) ? new ObjectId(value) : null;
  });
}

/**
 * Attempt the terminal write without delaying the response.
 *
 * @param db - Hawk database.
 * @param id - Acknowledged invocation ID, or null when no start was acknowledged.
 * @param outcome - First observed terminal outcome.
 * @param usage - Final provider measurements, when available.
 */
export function finishAskAiCall(db: Db, id: ObjectId | null, outcome: AskAiOutcome, usage: AskAiUsage): void {
  if (id) {
    bounded('terminal', writeAskAiTerminal(db, id, outcome, usage), 250);
  }
}
