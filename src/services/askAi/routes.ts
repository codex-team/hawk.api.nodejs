import '../../typeDefs/expressContext';
import express from 'express';
import { ObjectId } from 'mongodb';
import { getEventsFactory } from '../../resolvers/helpers/eventsFactory';
import { checkUserInWorkspaceByProjectId } from '../../directives/requireUserInWorkspace';
import { askAiService, SUGGESTION_FALLBACK_MESSAGE, type AiConversationMessage } from './service';
import { ForbiddenError } from 'apollo-server-express';
import type { AiStreamPart } from '@hawk.so/types';

const MAX_MESSAGES = 12;
const MAX_QUESTION_LENGTH = 8000;
const MAX_HISTORY_LENGTH = 32000;

/**
 * Only alternating assistant/user turns ending in a question are accepted.
 * The oldest turns are dropped and the preceding assistant answer is shortened to fit the history limit.
 * @param value - untrusted request body field
 * @returns validated conversation or null
 */
function parseConversation(value: unknown): AiConversationMessage[] | null {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_MESSAGES || value.length % 2 !== 0) {
    return null;
  }

  const messages: AiConversationMessage[] = [];

  for (const [index, item] of value.entries()) {
    const role = index % 2 === 0 ? 'assistant' : 'user';
    const message = item as Record<string, unknown> | null;

    if (!message || typeof message !== 'object' || message.role !== role ||
      typeof message.content !== 'string' || !message.content.trim()) {
      return null;
    }

    messages.push({
      role,
      content: message.content,
    });
  }

  if (messages[messages.length - 1].content.length > MAX_QUESTION_LENGTH) {
    return null;
  }

  let total = messages.reduce((sum, message) => sum + message.content.length, 0);

  while (total > MAX_HISTORY_LENGTH && messages.length > 2) {
    total -= messages[0].content.length + messages[1].content.length;
    messages.splice(0, 2);
  }

  if (total > MAX_HISTORY_LENGTH) {
    const availableLength = MAX_HISTORY_LENGTH - messages[1].content.length;
    const startLength = Math.floor(availableLength * 0.6);
    const endLength = availableLength - startLength;
    const answer = messages[0].content;

    messages[0].content = answer.slice(0, startLength) + answer.slice(-endLength);
  }

  return messages;
}

/**
 * Verify the requesting user is a member of the project's workspace.
 *
 * @param req - Express request
 * @param res - Express response
 * @param projectId - project id from query parameters (may be `string[]` if repeated)
 * @returns user id and validated project id if authorized, `null` otherwise (response already sent)
 */
async function authorizeProjectAccess(
  req: express.Request,
  res: express.Response,
  projectId: unknown
): Promise<{ userId: string; projectId: string } | null> {
  const userId = req.context?.user?.id;

  if (!userId) {
    res.status(401).json({ error: 'Unauthorized. Please provide authorization token.' });

    return null;
  }

  if (!projectId || typeof projectId !== 'string') {
    res.status(400).json({ error: 'projectId query parameter is required' });

    return null;
  }

  if (!ObjectId.isValid(projectId)) {
    res.status(400).json({ error: `Invalid projectId format: ${projectId}` });

    return null;
  }

  try {
    await checkUserInWorkspaceByProjectId(req.context, projectId);
  } catch (error) {
    if (!(error instanceof ForbiddenError)) {
      throw error;
    }

    res.status(403).json({ error: error.message });

    return null;
  }

  return {
    userId,
    projectId,
  };
}

/**
 * Create AI assistant router
 *
 * @returns Express router with AI assistant endpoints
 */
export function createAiStreamRouter(): express.Router {
  const router = express.Router();

  /**
   * GET /integration/ai/stream?projectId=<projectId>&eventId=<eventId>&originalEventId=<originalEventId>
   * Stream an AI suggestion for the event
   */
  /**
   * Handle both initial and follow-up streams.
   * @param req - request
   * @param res - response
   * @param next - Express error handler
   */
  const handleStream: express.RequestHandler = async (req, res, next) => {
    const abort = new AbortController();

    /** Abort response generation when connection is closed */
    res.on('close', () => abort.abort());

    try {
      const { projectId, eventId, originalEventId } = req.method === 'POST' ? (req.body ?? {}) : req.query;

      const authResult = await authorizeProjectAccess(req, res, projectId);

      if (!authResult) {
        return;
      }

      if (!eventId || typeof eventId !== 'string') {
        res.status(400).json({ error: 'eventId query parameter is required' });

        return;
      }

      if (!originalEventId || typeof originalEventId !== 'string') {
        res.status(400).json({ error: 'originalEventId query parameter is required' });

        return;
      }

      const messages = req.method === 'POST' ? parseConversation(req.body?.messages) : [];

      if (!messages) {
        res.status(400).json({ error: 'Invalid conversation history' });

        return;
      }

      const eventsFactory = getEventsFactory(req.context, authResult.projectId);

      let stream;

      try {
        stream = await askAiService.streamSuggestion(eventsFactory, eventId, originalEventId, abort.signal, messages);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Event not found') {
          throw error;
        }

        res.status(404).json({ error: error.message });

        return;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      try {
        for await (const part of stream) {
          if (abort.signal.aborted) {
            break;
          }

          res.write(`data: ${JSON.stringify(part)}\n\n`);
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          console.error(
            'AI response generation failed:',
            error instanceof Error ? error.message : String(error)
          );
          const part: AiStreamPart = {
            type: 'error',
            errorText: SUGGESTION_FALLBACK_MESSAGE,
          };

          res.write(`data: ${JSON.stringify(part)}\n\n`);
        }
      }

      res.end();
    } catch (error) {
      if (abort.signal.aborted) {
        return;
      }

      next(error);
    }
  };

  router.get('/stream', handleStream);
  router.post('/stream', handleStream);

  return router;
}

/**
 * Append AI assistant routes to Express app
 *
 * @param app - Express application instance
 */
export function appendAiAssistantRoutes(app: express.Application): void {
  app.use('/integration/ai', createAiStreamRouter());
}
