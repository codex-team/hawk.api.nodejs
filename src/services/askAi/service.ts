import HawkCatcher from '@hawk.so/nodejs';
import { ObjectId } from 'mongodb';
import { databases } from '../../mongo';
import { vercelAIApi } from '../../integrations/vercel-ai/';
import { buildEventPrompt, spotlightInstruction } from './security/spotlighting';
import { echoesNonce, SUGGESTION_FALLBACK_MESSAGE } from './security/nonceEcho';
import { createStreamGuard, guardSuggestionStream } from './security/holdback';
import { ctoInstruction } from './instructions/cto';
import { EventsFactoryInterface } from '../types';
import type { Event } from '../types';
import type { AiStream } from '@hawk.so/types';
import { finishAskAiCall, startAskAiProjectCall, type AskAiOutcome, type AskAiUsage } from './usage';

/** Identities from the calling interface, never from the suggestion prompt. */
interface SuggestionAttribution {
  userId?: string | ObjectId;
  projectId: string | ObjectId;
  workspaceId?: string | ObjectId;
}

interface CallAccounting {
  /** Resolves when start persistence succeeds, fails or times out. */
  ready: Promise<ObjectId | null>;
  onUsage: (usage: AskAiUsage) => void;
  /** Latches and writes the first terminal signal. */
  finish: (outcome: AskAiOutcome) => void;
}

const noAccounting: CallAccounting = {
  ready: Promise.resolve(null),
  onUsage: () => undefined,
  finish: () => undefined,
};

/**
 * Start accounting for a suggestion. The caller handles access checks.
 *
 * @param eventId - Requested event repetition ID.
 * @param originalEventId - Original event ID.
 * @param attribution - Authenticated actor and server-resolved project or workspace.
 * @returns An invocation tracker, or a no-op tracker when accounting is unavailable.
 */
function startAccounting(eventId: string, originalEventId: string, attribution?: SuggestionAttribution): CallAccounting {
  const db = databases.hawk;

  if (!db || !attribution?.userId || !ObjectId.isValid(attribution.userId) || !ObjectId.isValid(attribution.projectId) ||
    !ObjectId.isValid(eventId) || !ObjectId.isValid(originalEventId)) {
    return noAccounting;
  }

  const { userId, projectId, workspaceId } = attribution;
  const knownWorkspace = workspaceId && ObjectId.isValid(workspaceId) ? new ObjectId(workspaceId) : undefined;
  const ready = startAskAiProjectCall(db, new ObjectId(userId), new ObjectId(projectId), knownWorkspace).catch(() => {
    console.error('Ask AI accounting start failed');

    return null;
  });
  let usage: AskAiUsage = {};
  let terminalOutcome: AskAiOutcome | undefined;
  const persistTerminal = (outcome: AskAiOutcome, measured: AskAiUsage): void => {
    ready.then(id => finishAskAiCall(db, id, outcome, measured)).catch(() => {
      console.error('Ask AI accounting terminal write failed');
    });
  };

  return {
    ready,
    onUsage: (observed) => {
      if (terminalOutcome === undefined) {
        usage = observed;
      } else if (observed.inputTokens != null || observed.outputTokens != null) {
        // A pending provider read can report final usage after the client disconnects.
        persistTerminal(terminalOutcome, observed);
      }
    },
    finish: (outcome) => {
      if (terminalOutcome === undefined) {
        terminalOutcome = outcome;
        persistTerminal(outcome, usage);
      }
    },
  };
}

export { SUGGESTION_FALLBACK_MESSAGE };

/**
 * Report that the nonce check rejected an answer.
 *
 * Only the event ids are reported: the rejected text is attacker-influenced
 * payload, and shipping it to the tracker would turn a defense into a way of
 * copying arbitrary third-party data there.
 *
 * @param eventId - id of the event repetition the suggestion was built for
 * @param originalEventId - id of the original event
 */
function reportRejectedSuggestion(eventId: string, originalEventId: string): void {
  const context = {
    eventId,
    originalEventId,
  };

  console.error('AI suggestion rejected: model output echoed the data-block nonce', context);
  HawkCatcher.send(new Error('AI suggestion rejected: model output echoed the data-block nonce'), context);
}

/**
 * Record the first terminal outcome without modifying the guarded stream.
 *
 * @param stream - Guarded suggestion stream.
 * @param cleanup - Callback that removes the cancellation listener.
 * @param accounting - Tracker for the current suggestion.
 * @returns An async iterator forwarding the original parts and any stream error.
 */
async function * trackStream(stream: AiStream, cleanup: () => void, accounting: CallAccounting): AiStream {
  let hasAnswer = false;

  try {
    for await (const part of stream) {
      if (part.type === 'error') {
        accounting.finish('failure');
      } else {
        hasAnswer = hasAnswer || Boolean(part.delta.trim());
      }
      yield part;
    }
    accounting.finish(hasAnswer ? 'success' : 'failure');
  } catch (error) {
    accounting.finish('failure');
    throw error;
  } finally {
    accounting.finish('interrupted');
    cleanup();
  }
}

/**
 * Looks up an event and turns it into AI suggestion.
 */
export class AskAiService {
  /**
   * Generate suggestion for the event.
   *
   * The event payload is untrusted input, so the defense against prompt
   * injection sits here rather than in the transport.
   *
   * @param eventsFactory - events factory
   * @param eventId - event id
   * @param originalEventId - original event id
   * @param attribution - actor and project for accounting
   * @returns {Promise<string>} - suggestion
   */
  public async generateSuggestion(
    eventsFactory: EventsFactoryInterface,
    eventId: string,
    originalEventId: string,
    attribution?: SuggestionAttribution
  ): Promise<string> {
    const accounting = startAccounting(eventId, originalEventId, attribution);

    try {
      await accounting.ready;
      const event = await this.getEventOrThrow(eventsFactory, eventId, originalEventId);
      const { prompt, nonce } = buildEventPrompt(event.payload);
      const text = await vercelAIApi.complete({
        system: ctoInstruction + spotlightInstruction(nonce),
        prompt,
        onUsage: accounting.onUsage,
        onFailure: () => accounting.finish('failure'),
      });

      if (echoesNonce(text, nonce)) {
        accounting.finish('failure');
        reportRejectedSuggestion(eventId, originalEventId);

        return SUGGESTION_FALLBACK_MESSAGE;
      }
      accounting.finish(text.trim() ? 'success' : 'failure');

      return text;
    } catch (error) {
      accounting.finish('failure');
      throw error;
    }
  }

  /**
   * Generate a streaming suggestion for the event.
   *
   * @param eventsFactory - events factory
   * @param eventId - event id
   * @param originalEventId - original event id
   * @param signal - aborted when the answer is no longer wanted
   * @param attribution - actor and project for accounting
   * @returns {Promise<AiStream>} - suggestion, as the model writes it
   */
  public async streamSuggestion(
    eventsFactory: EventsFactoryInterface,
    eventId: string,
    originalEventId: string,
    signal: AbortSignal,
    attribution?: SuggestionAttribution
  ): Promise<AiStream> {
    const accounting = startAccounting(eventId, originalEventId, attribution);
    const abort = new AbortController();
    const onAbort = (): void => {
      accounting.finish('interrupted');
      abort.abort(signal.reason);
    };
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    const fail = (): void => accounting.finish('failure');

    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      await accounting.ready;
      const event = await this.getEventOrThrow(eventsFactory, eventId, originalEventId);
      const { prompt, nonce } = buildEventPrompt(event.payload);
      const stream = vercelAIApi.stream({
        system: ctoInstruction + spotlightInstruction(nonce),
        prompt,
        signal: abort.signal,
        onUsage: accounting.onUsage,
        onFailure: fail,
      });
      const guarded = guardSuggestionStream(stream, createStreamGuard(nonce), () => {
        fail();
        abort.abort();
        reportRejectedSuggestion(eventId, originalEventId);
      });

      return trackStream(guarded, cleanup, accounting);
    } catch (error) {
      fail();
      cleanup();
      throw error;
    }
  }

  /**
   * Find the event. A failed lookup is reported as a missing one.
   *
   * @param eventsFactory - events factory
   * @param eventId - event id
   * @param originalEventId - original event id
   * @returns {Promise<Event>} - event repetition
   */
  private async getEventOrThrow(
    eventsFactory: EventsFactoryInterface,
    eventId: string,
    originalEventId: string
  ): Promise<Event> {
    let event: Event | null;

    try {
      event = await eventsFactory.getEventRepetition(eventId, originalEventId);
    } catch {
      throw new Error('Event not found');
    }

    if (!event) {
      throw new Error('Event not found');
    }

    return event;
  }
}

export const askAiService = new AskAiService();
