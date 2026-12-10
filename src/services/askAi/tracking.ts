import type { AiStream, AiStreamPart } from '@hawk.so/types';
import type { EventsFactoryInterface } from '../types';
import { AskAiUsage } from './usage';
import { aiCallObserver } from '../../integrations/vercel-ai/observer';
import { requestContext } from '../../utils/requestContext';

type SuggestionMethod = (
  eventsFactory: EventsFactoryInterface, eventId: string, originalEventId: string, signal?: AbortSignal
) => Promise<string | AiStream>;

/**
 * Observe a guard rejection before returning the fallback or cancelling generation.
 */
export function observeSuggestionRejection(): void {
  const observer = aiCallObserver.current();

  if (observer) {
    observer.onFailure();
  }
}

/**
 * Record the outcome without changing the text or error returned to the caller.
 *
 * @param usage - Current invocation.
 * @param source - Original suggestion method.
 * @returns The original answer.
 */
async function trackSuggestion(usage: AskAiUsage, source: () => Promise<string>): Promise<string> {
  try {
    const text = await source();

    usage.finish(text.trim() ? 'success' : 'failure');

    return text;
  } catch (error) {
    usage.finish('failure');
    throw error;
  }
}

/**
 * Forward stream parts in order and record the first terminal outcome.
 * Re-enter the observer during reads so a lazy guard can report rejections.
 *
 * @param stream - Original suggestion stream.
 * @param usage - Current invocation.
 * @param cleanup - Remove the caller's abort listener.
 * @yields Original parts.
 */
async function * trackParts(stream: AiStream, usage: AskAiUsage, cleanup: () => void): AiStream {
  let hasAnswer = false;

  try {
    const iterator = stream[Symbol.asyncIterator]();
    const observed: AiStream = {
      [Symbol.asyncIterator]: (): AsyncIterator<AiStreamPart> => ({
        next: (): Promise<IteratorResult<AiStreamPart>> => aiCallObserver.run(usage.observer, () => iterator.next()),
        return: (): Promise<IteratorResult<AiStreamPart>> => aiCallObserver.run(usage.observer, () => iterator.return
          ? iterator.return()
          : Promise.resolve({
            done: true,
            value: undefined,
          })),
      }),
    };

    for await (const part of observed) {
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
async function trackStream(usage: AskAiUsage, source: () => Promise<AiStream>, signal?: AbortSignal): Promise<AiStream> {
  const interrupt = (): void => usage.finish('interrupted');
  const cleanup = (): void => signal?.removeEventListener('abort', interrupt);

  if (signal?.aborted) {
    interrupt();
  } else if (signal) {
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
 * Record usage at the suggestion service boundary without waiting for MongoDB.
 *
 * @param mode - Text or stream result returned by the method.
 * @returns Method decorator.
 */
export function TrackAskAiUsage(mode: 'text' | 'stream'): MethodDecorator {
  return (_target: unknown, _key: string | symbol, descriptor: PropertyDescriptor): void => {
    const original = descriptor.value as SuggestionMethod;

    descriptor.value = function (
      this: unknown, eventsFactory: EventsFactoryInterface, eventId: string, originalEventId: string, signal?: AbortSignal
    ): Promise<string | AiStream> {
      const usage = new AskAiUsage({
        userId: requestContext.get()?.userId,
        projectId: eventsFactory.projectId,
        eventId,
        originalEventId,
      });
      const invoke = (): Promise<string | AiStream> => aiCallObserver.run(usage.observer, () =>
        original.call(this, eventsFactory, eventId, originalEventId, signal));

      return mode === 'stream'
        ? trackStream(usage, () => invoke() as Promise<AiStream>, signal)
        : trackSuggestion(usage, () => invoke() as Promise<string>);
    };
  };
}
