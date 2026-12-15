import axios from 'axios';
import express from 'express';
import type { ContextFactories } from 'src/types/graphql';

import { appendMCPRoutes } from '../../src/integrations/mcp';
import { createMCPHandler } from '../../src/integrations/mcp/mcp';

jest.mock('../../src/integrations/mcp/mcp', () => ({
  createMCPHandler: jest.fn()
}));

describe('MCP origin validation', () => {
  const allowedOrigin = process.env.GARAGE_URL;

  afterAll(() => {
    if (allowedOrigin === undefined) {
      delete process.env.GARAGE_URL;
    } else {
      process.env.GARAGE_URL = allowedOrigin;
    }
  });

  test('should reject an unknown origin before calling the MCP handler', async () => {
    process.env.GARAGE_URL = 'https://garage.example.com';

    const handler = jest.fn();
    jest.mocked(createMCPHandler).mockReturnValue(handler);

    const app = express();
    appendMCPRoutes(app, {} as ContextFactories);

    const server = app.listen(0, '127.0.0.1');

    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();

      if (!address || typeof address === 'string') {
        throw new Error('Expected a TCP address');
      }

      const response = await axios.post(
        `http://127.0.0.1:${address.port}/integration/mcp`,
        {},
        {
          headers: { origin: 'https://unknown.example.com' },
          validateStatus: () => true
        }
      );

      expect(response.status).toBe(403);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  })
})