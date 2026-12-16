import '../../../src/env-test';
import HawkCatcher from '@hawk.so/nodejs';
import { EventAddons, EventData } from '@hawk.so/types';
import { Event } from '../../../src/services/types';
import { AskAiService } from '../../../src/services/askAi/service';
import { vercelAIApi } from '../../../src/integrations/vercel-ai';
import { ctoInstruction } from '../../../src/services/askAi/instructions/cto';
import {
  closeMarker,
  openMarker,
  UNTRUSTED_DATA_MARKER_NAME
} from '../../../src/services/askAi/security/spotlighting';
import { SUGGESTION_FALLBACK_MESSAGE } from '../../../src/services/askAi/security/nonceEcho';

jest.mock('../../../src/integrations/vercel-ai/', () => ({
  vercelAIApi: {
    complete: jest.fn(),
    stream: jest.fn(),
  },
}));

jest.mock('@hawk.so/nodejs', () => ({
  __esModule: true,
  default: { send: jest.fn() },
}));

/**
 * Extract the per-request nonce from the prompt handed to the transport
 *
 * @param prompt - prompt captured from the transport's `complete`/`stream` call
 * @returns {string} nonce carried by the untrusted-data marker
 */
function nonceFromPrompt(prompt: string): string {
  const match = prompt.match(new RegExp(`<<${UNTRUSTED_DATA_MARKER_NAME} ([0-9a-f]{32})>>`));

  if (!match) {
    throw new Error('Prompt does not contain the untrusted-data marker');
  }

  return match[1];
}

/**
 * Parsed event object extracted from the spotlighted prompt
 */
interface SerializedPromptEvent {
  catcherType: string;
  firstOccurrenceTimestamp: number;
  currentRepetitionTimestamp: number;
  totalCount: number;
  usersAffected: number;
  payload: Record<string, unknown>;
}

/**
 * Unwrap the spotlighting markers and parse the serialized event JSON from a prompt
 *
 * @param prompt - prompt captured from the transport's `complete`/`stream` call
 * @returns {SerializedPromptEvent} parsed event object sent to the model
 */
function eventFromPrompt(prompt: string): SerializedPromptEvent {
  const nonce = nonceFromPrompt(prompt);
  const body = prompt
    .replace(`${openMarker(nonce)}\n`, '')
    .replace(`\n${closeMarker(nonce)}`, '')
    .trim();

  return JSON.parse(body.replace(/^Event:\s*/, '')) as SerializedPromptEvent;
}

describe('AskAiService', () => {
  let askAiService: AskAiService;
  let consoleErrorSpy: jest.SpyInstance;
  const testEventId = 'repetition-id';
  const testOriginalEventId = 'original-event-id';
  const testPayloadWithoutUser: EventData<EventAddons> = {
    title: 'TypeError: cannot read property of undefined',
    breadcrumbs: [
      {
        timestamp: 1700000990000,
        type: 'request',
        category: 'fetch',
        message: 'GET /api/cart 401',
      },
    ],
  };
  const testPayload: EventData<EventAddons> = {
    ...testPayloadWithoutUser,
    user: {
      id: 'user-1',
      name: 'Test User',
    },
  };
  const testEvent: Event = {
    _id: testEventId,
    catcherType: 'errors/javascript',
    timestamp: 1700001000,
    originalTimestamp: 1700000000,
    totalCount: 12,
    usersAffected: 4,
    payload: testPayload,
  };

  /**
   * Build a stub events factory returning the given event
   *
   * @param event - event repetition to resolve, or null when not found
   * @returns {object} stub factory
   */
  const createEventsFactory = (event: Event | null): { getEventRepetition: jest.Mock } => ({
    getEventRepetition: jest.fn().mockResolvedValue(event),
  });

  const eventsFactoryWithPayload = (): ReturnType<typeof createEventsFactory> => createEventsFactory(testEvent);

  /**
   * Make the transport answer with the nonce it was given, as a model
   * reproducing the data markers would
   */
  const respondWithNonce = (): void => {
    (vercelAIApi.complete as jest.Mock).mockImplementation((async ({ prompt }: { prompt: string }) => (
      `Service marker: ${nonceFromPrompt(prompt)}`
    )) as never);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    askAiService = new AskAiService();
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  describe('generateSuggestion', () => {
    it('should spotlight the event with metadata and breadcrumbs, strip user, and return the answer unchanged', async () => {
      (vercelAIApi.complete as jest.Mock).mockResolvedValue('generated suggestion');

      const result = await askAiService.generateSuggestion(eventsFactoryWithPayload(), testEventId, testOriginalEventId);
      const args = (vercelAIApi.complete as jest.Mock).mock.calls[0][0] as { system: string; prompt: string };
      const parsed = eventFromPrompt(args.prompt);

      expect(parsed.catcherType).toBe('errors/javascript');
      expect(parsed.firstOccurrenceTimestamp).toBe(1700000000);
      expect(parsed.currentRepetitionTimestamp).toBe(1700001000);
      expect(parsed.totalCount).toBe(12);
      expect(parsed.usersAffected).toBe(4);
      expect(parsed.payload).toEqual(testPayloadWithoutUser);
      expect(parsed.payload).not.toHaveProperty('user');
      expect(args.system.startsWith(ctoInstruction)).toBe(true);
      expect(args.system).toContain(nonceFromPrompt(args.prompt));
      expect(result).toBe('generated suggestion');
    });

    it('should throw Event not found when the events factory returns nothing', async () => {
      await expect(
        askAiService.generateSuggestion(createEventsFactory(null), testEventId, testOriginalEventId)
      ).rejects.toThrow('Event not found');

      expect(vercelAIApi.complete).not.toHaveBeenCalled();
    });

    it('should normalize a thrown lookup failure to Event not found', async () => {
      const eventsFactory = {
        getEventRepetition: jest.fn().mockRejectedValue(new Error(`Cant find event repetition for repetitionId: ${testEventId}`)),
      };

      await expect(
        askAiService.generateSuggestion(eventsFactory, testEventId, testOriginalEventId)
      ).rejects.toThrow('Event not found');

      expect(vercelAIApi.complete).not.toHaveBeenCalled();
    });

    it('should return the fallback and report the event ids when the answer echoes the nonce', async () => {
      respondWithNonce();

      const result = await askAiService.generateSuggestion(eventsFactoryWithPayload(), testEventId, testOriginalEventId);
      const eventIds = expect.objectContaining({
        eventId: testEventId,
        originalEventId: testOriginalEventId,
      });

      expect(result).toBe(SUGGESTION_FALLBACK_MESSAGE);
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), eventIds);
      expect(HawkCatcher.send).toHaveBeenCalledWith(expect.any(Error), eventIds);
    });

    it('should not report the rejected model output', async () => {
      respondWithNonce();

      await askAiService.generateSuggestion(eventsFactoryWithPayload(), testEventId, testOriginalEventId);

      /**
       * The rejected text is attacker-influenced payload; reporting it would
       * turn the check into a way of copying third-party data into Hawk
       */
      const [error, context] = (HawkCatcher.send as jest.Mock).mock.calls[0] as [Error, unknown];

      expect(error.message).not.toContain('Service marker');
      expect(JSON.stringify(context)).not.toContain('Service marker');
    });
  });

  describe('streamSuggestion', () => {
    it('passes follow-up turns after the protected event prompt', async () => {
      (vercelAIApi.stream as jest.Mock).mockReturnValue((async function * () {
        yield { type: 'text-delta', delta: 'Clarification' };
      })());
      const messages = [
        { role: 'assistant' as const, content: 'Initial answer' },
        { role: 'user' as const, content: 'Why?' },
      ];

      await askAiService.streamSuggestion(eventsFactoryWithPayload(), testEventId, testOriginalEventId, new AbortController().signal, messages);
      const args = (vercelAIApi.stream as jest.Mock).mock.calls[0][0] as { prompt: string;
        messages: typeof messages; };

      expect(eventFromPrompt(args.prompt).payload).toEqual(testPayloadWithoutUser);
      expect(args.messages).toEqual(messages);
    });

    it('should spotlight the event with metadata and breadcrumbs, and strip user', async () => {
      const streamResult = (async function * () {
        yield { type: 'text-delta', delta: 'Answer' };
      })();

      (vercelAIApi.stream as jest.Mock).mockReturnValue(streamResult);

      await askAiService.streamSuggestion(eventsFactoryWithPayload(), testEventId, testOriginalEventId, new AbortController().signal);
      const args = (vercelAIApi.stream as jest.Mock).mock.calls[0][0] as { system: string; prompt: string };
      const parsed = eventFromPrompt(args.prompt);

      expect(parsed.catcherType).toBe('errors/javascript');
      expect(parsed.firstOccurrenceTimestamp).toBe(1700000000);
      expect(parsed.currentRepetitionTimestamp).toBe(1700001000);
      expect(parsed.totalCount).toBe(12);
      expect(parsed.usersAffected).toBe(4);
      expect(parsed.payload).toEqual(testPayloadWithoutUser);
      expect(parsed.payload).not.toHaveProperty('user');
      expect(args.system.startsWith(ctoInstruction)).toBe(true);
      expect(args.system).toContain(nonceFromPrompt(args.prompt));
    });

    it('should let the caller stop the model call', async () => {
      const streamResult = (async function * () {
        yield { type: 'text-delta', delta: 'Answer' };
      })();

      (vercelAIApi.stream as jest.Mock).mockReturnValue(streamResult);

      const controller = new AbortController();

      await askAiService.streamSuggestion(eventsFactoryWithPayload(), testEventId, testOriginalEventId, controller.signal);
      const args = (vercelAIApi.stream as jest.Mock).mock.calls[0][0] as { signal: AbortSignal };

      controller.abort();

      expect(args.signal.aborted).toBe(true);
    });

    it('should throw Event not found when the events factory returns nothing', async () => {
      await expect(
        askAiService.streamSuggestion(createEventsFactory(null), testEventId, testOriginalEventId, new AbortController().signal)
      ).rejects.toThrow('Event not found');

      expect(vercelAIApi.stream).not.toHaveBeenCalled();
    });

    it('should scan the stream with this request\'s nonce, report the event ids and stop the model call when it fires', async () => {
      (vercelAIApi.stream as jest.Mock).mockImplementation(({ prompt }: { prompt: string }) => (async function * () {
        yield {
          type: 'text-delta',
          delta: `service marker ${nonceFromPrompt(prompt)}`,
        };
      })());

      const stream = await askAiService.streamSuggestion(
        eventsFactoryWithPayload(),
        testEventId,
        testOriginalEventId,
        new AbortController().signal
      );
      const received = [];

      for await (const part of stream) {
        received.push(part);
      }

      const eventIds = expect.objectContaining({
        eventId: testEventId,
        originalEventId: testOriginalEventId,
      });
      const args = (vercelAIApi.stream as jest.Mock).mock.calls[0][0] as { signal: AbortSignal };

      expect(received).toEqual([ {
        type: 'error',
        errorText: SUGGESTION_FALLBACK_MESSAGE,
      } ]);
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), eventIds);
      expect(HawkCatcher.send).toHaveBeenCalledWith(expect.any(Error), eventIds);
      expect(args.signal.aborted).toBe(true);
    });
  });
});
