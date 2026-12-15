import HawkCatcher from '@hawk.so/nodejs';
import { Db, ObjectId } from 'mongodb';
import { databases } from '../../mongo';
import type { AiCallObserver, AiCallUsage } from '../../integrations/vercel-ai/observer';

export type AskAiOutcome = 'success' | 'failure' | 'interrupted' | 'cached';
export type AskAiTier = 'free' | 'paid' | null;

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
 * Identifiers needed to start recording one suggestion call.
 *
 * Invalid or missing values leave the call unrecorded.
 */
export interface AskAiUsageOptions {
  userId?: string | ObjectId;
  projectId?: string | ObjectId;
  eventId?: string | ObjectId;
  originalEventId?: string | ObjectId;
}

/**
 * Report a tracking failure to Hawk without leaking payloads.
 *
 * @param message - Operation description, free of prompts and answers.
 */
function report(message: string): void {
  try {
    HawkCatcher.send(new Error(message));
  } catch {
    // A reporter failure must not affect the suggestion or the write deadline.
  }
}

/**
 * Apply a deadline without cancelling the underlying operation.
 *
 * @typeParam T - Operation result.
 * @param operation - Operation name used in failure reports.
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
          report(`Ask AI usage ${operation} timed out`);
          resolve(undefined);
        }, Math.max(0, milliseconds));
      }),
    ]);
  } catch {
    report(`Ask AI usage ${operation} failed`);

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
 * @param id - Invocation ID assigned before the start write.
 * @param outcome - First terminal outcome observed by the caller.
 * @param usage - Final provider token counts, if available.
 * @returns Whether the acknowledged update matched the start.
 * @throws If the update fails or is not acknowledged.
 */
export async function writeAskAiTerminal(
  db: Db, id: ObjectId, outcome: AskAiOutcome, usage: AiCallUsage
): Promise<boolean> {
  const valid = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

  const result = await db.collection<AskAiCall>('askAiCalls').updateOne({ _id: id }, [
    {
      $set: {
        outcome: { $ifNull: ['$outcome', outcome] },
        inputTokens: { $ifNull: ['$inputTokens', valid(usage.inputTokens)] },
        outputTokens: { $ifNull: ['$outputTokens', valid(usage.outputTokens)] },
      },
    },
  ]);

  if (!result.acknowledged) {
    throw new Error('Ask AI terminal write was not acknowledged');
  }

  return result.matchedCount === 1;
}

/**
 * Read an ID-shaped value.
 *
 * @param value - Candidate ID.
 * @returns The ObjectId, or undefined when the value is not one.
 */
function toObjectId(value: string | ObjectId | undefined): ObjectId | undefined {
  if (value instanceof ObjectId) {
    return value;
  }

  return typeof value === 'string' && ObjectId.isValid(value) ? new ObjectId(value) : undefined;
}

/**
 * One recorded Ask AI invocation.
 *
 * Starts in the constructor, resolves attribution itself and accepts terminal
 * observations through {@link AskAiUsage.finish} and {@link AskAiUsage.observer}.
 * Nothing here blocks the caller's response: every write is fire-and-forget
 * within its budget.
 */
export class AskAiUsage {
  /**
   * Resolves to the invocation ID once the start write settles or times out,
   * or to null if no start write was attempted.
   *
   * Response paths never await it; terminal writes use it for ordering.
   */
  public readonly ready: Promise<ObjectId | null>;

  /**
   * Observer the integration reports provider measurements through.
   */
  public readonly observer: AiCallObserver;

  /**
   * First terminal outcome observed, once any observation arrives.
   */
  private terminalOutcome?: AskAiOutcome;

  /**
   * Database selected at the start of this invocation.
   */
  private readonly db: Db | null;

  /**
   * Usage observed before the terminal outcome, if any.
   */
  private usage: AiCallUsage = {};

  /**
   * Start write of this invocation, when one was attempted.
   *
   * It may settle after the recording deadline; a terminal write that found
   * no start waits for it before retrying once.
   */
  private startWrite?: Promise<void>;

  /**
   * Start recording one suggestion call.
   *
   * Malformed IDs, a missing actor or an unavailable database leave the
   * instance inert: the observer and finish become no-ops.
   *
   * @param options - Actor and identities of the call being made.
   */
  constructor(options: AskAiUsageOptions) {
    const db = this.db = databases.hawk;
    const userId = toObjectId(options.userId);
    const projectId = toObjectId(options.projectId);
    const eventId = toObjectId(options.eventId);
    const originalEventId = toObjectId(options.originalEventId);

    this.observer = {
      onUsage: (observed: AiCallUsage): void => {
        if (this.terminalOutcome === undefined) {
          this.usage = observed;
        } else if (observed.inputTokens != null || observed.outputTokens != null) {
          // A pending provider read can report final usage after the outcome latched.
          this.persist(this.terminalOutcome, observed);
        }
      },
      onFailure: (): void => this.finish('failure'),
    };

    this.ready = db && userId && projectId && eventId && originalEventId
      ? this.start(db, userId, projectId).catch(() => {
        report('Ask AI usage start failed');

        return null;
      })
      : Promise.resolve(null);
  }

  /**
   * Record the first terminal outcome and any usage observed before it.
   *
   * @param outcome - First observed terminal outcome.
   */
  public finish(outcome: AskAiOutcome): void {
    if (this.terminalOutcome === undefined) {
      this.terminalOutcome = outcome;
      this.persist(outcome, this.usage);
    }
  }

  /**
   * Resolve attribution and persist the start.
   *
   * The invocation ID is assigned and startedAt captured before any
   * attribution read, so the reporting day is the processing start.
   * Keep the ID after a write failure or timeout: the start may have committed.
   *
   * @param db - Hawk database.
   * @param userId - Authenticated actor ID.
   * @param projectId - ID of the stored project the suggestion is about.
   * @returns The invocation ID, or null if attribution prevented a write.
   */
  private async start(db: Db, userId: ObjectId, projectId: ObjectId): Promise<ObjectId | null> {
    const start = Date.now();
    const id = new ObjectId();
    const deadline = start + 250;
    const attributionDeadline = start + 100;
    const workspaceId = await bounded('workspace lookup', this.resolveWorkspace(db, projectId), attributionDeadline - Date.now());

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

    const startWrite = writeAskAiStart(db, call);

    this.startWrite = startWrite;
    await bounded('start', startWrite, deadline - Date.now());

    return id;
  }

  /**
   * Look up the workspace assigned to the stored project.
   *
   * @param db - Hawk database.
   * @param projectId - ID of the stored project.
   * @returns The workspace ID, or null when it cannot be resolved.
   */
  private async resolveWorkspace(db: Db, projectId: ObjectId): Promise<ObjectId | null> {
    const value: unknown = (await db.collection('projects').findOne(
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
  }

  /**
   * Write terminal facts once the start attempt has settled.
   *
   * A start write can commit after its deadline, leaving the first terminal
   * update unmatched; the update is then retried once after the write settles.
   *
   * @param outcome - Latched terminal outcome.
   * @param usage - Final provider measurements, when available.
   */
  private persist(outcome: AskAiOutcome, usage: AiCallUsage): void {
    const db = this.db;

    this.ready.then(async (id) => {
      if (id && db) {
        let matched = await bounded('terminal', writeAskAiTerminal(db, id, outcome, usage), 250);

        if (matched === false && this.startWrite !== undefined) {
          await this.startWrite.catch(() => undefined);
          matched = await bounded('terminal', writeAskAiTerminal(db, id, outcome, usage), 250);
        }

        if (matched === false) {
          report('Ask AI usage terminal update found no start');
        }
      }
    }).catch(() => report('Ask AI usage terminal write failed'));
  }
}
