import { Collection, Db, OptionalId } from 'mongodb';
import AbstractModelFactory from './abstactModelFactory';
import OAuthClientModel from './oauthClient';
import type { OAuthClientDBScheme } from '@hawk.so/types';
import { randomUUID } from 'crypto';

export default class OAuthClientsFactory extends AbstractModelFactory<OptionalId<OAuthClientDBScheme>, OAuthClientModel> {
  protected collection: Collection<OptionalId<OAuthClientDBScheme>>;

  constructor(dbConnection: Db) {
    super(dbConnection, OAuthClientModel);
    this.collection = dbConnection.collection('oauthClients');
  }

  /**
   * Creates a new grant for an authorized OAuth client.
   * @param userId - ID of the user authorizing the client.
   * @param clientId - Public client identifier.
   * @param redirectHost - Host from the redirect URI used for authorization.
   * @returns Nothing.
   */
  public async create(
    userId: string,
    clientId: string,
    redirectHost: string
  ): Promise<void> {
    const refreshJti = randomUUID();

    await this.collection.updateOne(
      {
        userId,
        clientId,
      },
      {
        $set: {
          redirectHost,
          revokedAt: null,
          jti: refreshJti,
          scopes: ['mcp:tools', 'mcp:resources'],
        },
        $setOnInsert: {
          userId,
          clientId,
          createdAt: new Date(),
          label: 'MCP token',
          lastUsedAt: null,
          permissions: ['read', 'write'],
          requestCount: 0,
        },
      },
      { upsert: true }
    );
  }

  /**
   * Finds the grant for a user and client.
   *
   * @param userId - User identifier bound to the grant.
   * @param clientId - Public client identifier bound to the grant.
   * @returns The OAuth grant, or null when it does not exist.
   */
  public async findGrant(userId: string, clientId: string): Promise<OAuthClientModel | null> {
    const grant = await this.findOne({
      userId,
      clientId,
    });

    return grant;
  }

  /**
   * Atomically replaces the active refresh-token identifier to prevent token reuse.
   *
   * @param userId - User identifier bound to the grant.
   * @param clientId - Public client identifier bound to the grant.
   * @param oldJti - Refresh-token identifier currently stored on the grant.
   * @param newJti - Refresh-token identifier to store.
   * @returns Whether the current identifier was successfully replaced.
   */
  public async rotateRefreshJti(
    userId: string,
    clientId: string,
    oldJti: string,
    newJti: string
  ): Promise<boolean> {
    const result = await this.collection.updateOne(
      {
        userId,
        clientId,
        jti: oldJti,
        revokedAt: null,
      },
      { $set: { jti: newJti } }
    );

    return result.modifiedCount === 1;
  }

  /**
   * Revokes an active grant bound to the specified client.
   *
   * @param userId - User identifier bound to the grant.
   * @param clientId - Public client identifier bound to the grant.
   * @returns Whether an active grant was revoked.
   */
  public async revoke(userId: string, clientId: string): Promise<boolean> {
    const result = await this.collection.updateOne(
      {
        userId,
        clientId,
        revokedAt: null,
      },
      { $set: { revokedAt: new Date() } }
    );

    return result.modifiedCount === 1;
  }

  /**
   * Tracks token usage.
   * Updates `lastUsedAt` and increases `requestCount`
   * @param userId - User identifier bound to the grant.
   * @param clientId - Client identifier encoded in the access token.
   * @returns Grant owner ID when the grant is active, otherwise null.
   */
  public async trackUse(userId: string, clientId: string): Promise<string | null> {
    const filter = {
      userId,
      clientId,
      revokedAt: null,
    };
    const grant = await this.collection.findOne(filter);

    if (!grant) {
      return null;
    }

    const update: { $inc: { requestCount: number }; $set?: { lastUsedAt: Date } } = {
      $inc: { requestCount: 1 },
    };

    if (!grant.lastUsedAt || grant.lastUsedAt.getTime() <= Date.now() - 60 * 60 * 1000) {
      update.$set = { lastUsedAt: new Date() };
    }

    const result = await this.collection.updateOne(filter, update);

    return result.matchedCount === 1 ? grant.userId ?? null : null;
  }
}
