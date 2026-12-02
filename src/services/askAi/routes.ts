import '../../typeDefs/expressContext';
import express from 'express';
import { ObjectId } from 'mongodb';
import { getEventsFactory } from '../../resolvers/helpers/eventsFactory';
import { checkUserInWorkspaceByProjectId } from '../../directives/requireUserInWorkspace';
import { askAiService, SUGGESTION_FALLBACK_MESSAGE } from './service';
import { ForbiddenError } from 'apollo-server-express';
import type { AiStreamPart } from '@hawk.so/types';

/**
 * Verify the requesting user is a member of the project's workspace.
 *
 * @param req - Express request
 * @param res - Express response
 * @param projectId - project id from query parameters (may be `string[]` if repeated)
 * @returns Authenticated actor, project, and the resolved workspace if available; null after sending a refusal.
 * @throws If the access check fails for a reason other than a refusal.
 */
async function authorizeProjectAccess(
  req: express.Request,
  res: express.Response,
  projectId: unknown
): Promise<{ userId: string; projectId: string; workspaceId?: string } | null> {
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

  let workspaceId: string | null;

  try {
    workspaceId = await checkUserInWorkspaceByProjectId(req.context, projectId);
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
    workspaceId: workspaceId ?? undefined,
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
  router.get('/stream', async (req, res, next) => {
    const abort = new AbortController();

    /** Abort response generation when connection is closed */
    res.on('close', () => abort.abort());

    try {
      const { projectId, eventId, originalEventId } = req.query;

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

      const eventsFactory = getEventsFactory(req.context, authResult.projectId);

      let stream;

      try {
        stream = await askAiService.streamSuggestion(eventsFactory, eventId, originalEventId, abort.signal, authResult);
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
  });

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
