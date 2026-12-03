/* eslint-disable @typescript-eslint/camelcase, camelcase */
import express from 'express';
import { ContextFactories } from '../../types/graphql';
import { createMCPHandler } from './mcp';
import { verifyJWT } from '../../utils/verifyJWT';
import { requireBearerAuth } from '@modelcontextprotocol/express';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';

import type { Response } from 'express';
import type { OAuthJWTData, ProtectedResourceMetadataResponse } from '../../oauth/types';
import type { AuthInfo, OAuthTokenVerifier } from '@modelcontextprotocol/server';
import type { Secret } from 'jsonwebtoken';

/**
 * Appends MCP route to Express App
 *
 * @param app - Express application instance
 * @param factories - context factories for database access
 */
export function appendMCPRoutes(app: express.Application, factories: ContextFactories): void {
  const handler = createMCPHandler(factories);

  /**
   * Used by {@link authMiddleware}. Checks access token validity
   *
   * On SUCCESS returns the resulting {@link AuthInfo}, which the serving entry surfaces to MCP request handlers
   *
   * On ERROR throws OAuthError
   */
  const tokenVerifier: OAuthTokenVerifier = {
    verifyAccessToken: async (token: string) => {
      const data = verifyJWT<OAuthJWTData>(token, process.env.JWT_OAUTH_SECRET_ACCESS_TOKEN as Secret);

      if (!data) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token');
      }

      if (
        typeof data.userId !== 'string' ||
        typeof data.clientId !== 'string' ||
        !Array.isArray(data.scopes) ||
        !data.scopes.every(scope => scope === 'mcp:tools' || scope === 'mcp:resources')
      ) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token');
      }

      const userId = await factories.oauthFactory.trackUse(data.userId, data.clientId);

      if (!userId) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid or expired access token');
      }

      return {
        token,
        clientId: data.clientId,
        scopes: data.scopes,
        expiresAt: data.exp,
        extra: { userId },
      };
    },
  };

  /**
   * Express middleware that requires a valid Bearer token in the Authorization header
   *
   * On failure the middleware sends a JSON OAuth error body and a WWW-Authenticate: Bearer …
   * challenge that includes the configured resource_metadata URL
   * so clients can discover the Authorization Server
   */
  const authMiddleware = requireBearerAuth({
    verifier: tokenVerifier,
    resourceMetadataUrl:
      `${process.env.API_URL}/.well-known/oauth-protected-resource/integration/mcp`,
  });

  /**
   * Protected Resource Metadata (PRM) discovery
   *
   * Client retrieves metadata the authorization server,
   * supported scopes, and other resource information
   */
  app.get(
    '/.well-known/oauth-protected-resource/integration/mcp',
    (_req, res: Response<ProtectedResourceMetadataResponse>) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.json({
        resource: `${process.env.API_URL}/integration/mcp`,
        authorization_servers: [
          `${process.env.API_URL}`,
        ],
        scopes_supported: [
          'mcp:tools',
          'mcp:resources',
        ],
      });
    }
  );

  const allowedOrigin = new URL(process.env.GARAGE_URL!).origin;

  app.options('/integration/mcp', (_req, res) => res.sendStatus(204));
  app.use('/integration/mcp', authMiddleware, (req, res) => {
    const origin = req.headers.origin;

    if (origin !== undefined && origin !== allowedOrigin) {
      res.status(403).send('Forbidden');
      return;
    }

    return handler(req, res, req.body);
  });
}
