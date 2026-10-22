import express from 'express';
import { ContextFactories } from 'src/types/graphql';
import { createMCPHandler } from './mcp';
import { useMCPAuth } from './auth';
import { authMiddleware } from './auth/authMiddleware';

/**
 * Appends MCP route to Express App
 *
 * @param app - Express application instance
 * @param factories - context factories for database access
 */
export function appendMCPRoutes(app: express.Application, factories: ContextFactories): void {
  useMCPAuth(app, factories);
  const handler = createMCPHandler(factories);

  const allowedOrigin = new URL(process.env.GARAGE_URL!).origin;
  app.use('/integration/mcp', authMiddleware, (req, res) => {
    const origin = req.headers.origin;

    if (origin !== undefined && origin !== allowedOrigin) {
      res.status(403).send('Forbidden');
      return;
    }

    return handler(req, res, req.body);
  });
}
