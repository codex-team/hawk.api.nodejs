import type { AiStream } from '@hawk.so/types';
import { SUGGESTION_FALLBACK_MESSAGE, SuggestionRejectedError } from './security/nonceEcho';
import type { EventsFactoryInterface } from '../types';
import { AskAiUsage } from './usage';
import { aiCallObserver } from '../../integrations/vercel-ai/observer';
import { requestContext } from '../../utils/requestContext';

/**
 * Typed shape of a text-suggestion method the tracking decorator accepts.
 */
type TextSuggestionMethod = (
  this: unknown, eventsFactory: EventsFactoryInterface, eventId: string, originalEventId: string
) => Promise<string>;

/**
 * Typed shape of a stream-suggestion method the tracking decorator accepts.
 */
type StreamSuggestionMethod = (
  this: unknown, eventsFactory: EventsFactoryInterface, eventId: string, originalEventId: string, signal: AbortSignal
) => Promise<AiStream>;

/**
 * Record the outcome without changing the text or error returned to the caller.
 * A rejected suggestion returns the fallback instead of the thrown error.
 *
 * @param usage - Current invocation.
 * @param source - Original suggestion method.
 * @returns The original answer, or the fallback for a rejected one.
 */
async function trackSuggestion(usage: AskAiUsage, source: () => Promise<string>): Promise<string> {
  try {
    const text = await source();

    usage.finish(text.trim() ? 'success' : 'failure');

    return text;
  } catch (error) {
    usage.finish('failure');

    if (error instanceof SuggestionRejectedError) {
      return SUGGESTION_FALLBACK_MESSAGE;
    }

    throw error;
  }
}

/**
 * Forward stream parts in order and record the first terminal outcome.
 *
 * @param stream - Original suggestion stream.
 * @param usage - Current invocation.
 * @param cleanup - Remove the caller's abort listener.
 * @yields Original parts.
 */
async function * trackParts(stream: AiStream, usage: AskAiUsage, cleanup: () => void): AiStream {
  let hasAnswer = false;

  try {
    for await (const part of stream) {
      if (part.type === 'error') {
        usage.finish('failure');
      } else {
        hasAnswer = hasAnswer || Boolean(part.delta.trim());
      }
      yield part;
    }
    usage.finish(hasAnswer ? 'success' : 'failure');
  } catch (error) {
    usage.finish('failure');
    throw error;
  } finally {
    usage.finish('interrupted');
    cleanup();
  }
}

/**
 * Track the stream from the start of event lookup, including client disconnects
 * and failures before the iterator becomes available.
 *
 * @param usage - Current invocation.
 * @param source - Original suggestion method.
 * @param signal - Client cancellation signal.
 * @returns The stream with its parts unchanged.
 */
async function trackStream(usage: AskAiUsage, source: () => Promise<AiStream>, signal: AbortSignal): Promise<AiStream> {
  const interrupt = (): void => usage.finish('interrupted');
  const cleanup = (): void => signal.removeEventListener('abort', interrupt);

  if (signal.aborted) {
    interrupt();
  } else {
    signal.addEventListener('abort', interrupt, { once: true });
  }

  try {
    const stream = await source();

    return trackParts(stream, usage, cleanup);
  } catch (error) {
    usage.finish('failure');
    cleanup();
    throw error;
  }
}

/**
 * Record usage at the text-suggestion service boundary without waiting for
 * MongoDB. A method that does not match {@link TextSuggestionMethod} does not
 * compile when decorated.
 *
 * @param _target - Class the method belongs to.
 * @param _key - Method name.
 * @param descriptor - Method descriptor to wrap.
 */
export function TrackAskAiUsageText(
  _target: unknown,
  _key: string | symbol,
  descriptor: TypedPropertyDescriptor<TextSuggestionMethod>
): void {
  const original = descriptor.value;

  if (original === undefined) {
    return;
  }

  descriptor.value = function (
    this: unknown, eventsFactory: EventsFactoryInterface, eventId: string, originalEventId: string
  ): Promise<string> {
    const usage = new AskAiUsage({
      userId: requestContext.get()?.userId,
      projectId: eventsFactory.projectId,
      eventId,
      originalEventId,
    });

    return trackSuggestion(usage, () => aiCallObserver.run(usage.observer, () =>
      original.call(this, eventsFactory, eventId, originalEventId)));
  };
}

/**
 * Record usage at the stream-suggestion service boundary without waiting for
 * MongoDB. A method that does not match {@link StreamSuggestionMethod} does not
 * compile when decorated.
 *
 * @param _target - Class the method belongs to.
 * @param _key - Method name.
 * @param descriptor - Method descriptor to wrap.
 */
export function TrackAskAiUsageStream(
  _target: unknown,
  _key: string | symbol,
  descriptor: TypedPropertyDescriptor<StreamSuggestionMethod>
): void {
  const original = descriptor.value;

  if (original === undefined) {
    return;
  }

  descriptor.value = function (
    this: unknown, eventsFactory: EventsFactoryInterface, eventId: string, originalEventId: string, signal: AbortSignal
  ): Promise<AiStream> {
    const usage = new AskAiUsage({
      userId: requestContext.get()?.userId,
      projectId: eventsFactory.projectId,
      eventId,
      originalEventId,
    });

    return trackStream(usage, () => aiCallObserver.run(usage.observer, () =>
      original.call(this, eventsFactory, eventId, originalEventId, signal)), signal);
  };
}
