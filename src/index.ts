import './typeDefs/expressContext';
import { ApolloServer } from 'apollo-server-express';
import express from 'express';
import * as mongo from './mongo';
import * as rabbitmq from './rabbitmq';
import jwt, { Secret } from 'jsonwebtoken';
import http from 'http';
import { ExpressContext } from 'apollo-server-express/dist/ApolloServer';
import { ContextFactories, ResolverContextBase, UserJWTData } from './types/graphql';
import UsersFactory from './models/usersFactory';
import { GraphQLError } from 'graphql';
import WorkspacesFactory from './models/workspacesFactory';
import DataLoaders from './dataLoaders';
import HawkCatcher from '@hawk.so/nodejs';
// import { express as voyagerMiddleware } from 'graphql-voyager/middleware';
/*
 * @ts-ignore
 * import Accounting from 'codex-accounting-sdk';
 */
import Billing from './billing';
import bodyParser from 'body-parser';
import { ApolloServerPluginLandingPageGraphQLPlayground, ApolloServerPluginLandingPageDisabled } from 'apollo-server-core';
import ProjectsFactory from './models/projectsFactory';
import { NonCriticalError } from './errors';
import PlansFactory from './models/plansFactory';
import BusinessOperationsFactory from './models/businessOperationsFactory';
import schema from './schema';
import { graphqlUploadExpress } from 'graphql-upload';
import { metricsMiddleware, createMetricsServer, graphqlMetricsPlugin } from './metrics';
import { requestLogger } from './utils/logger';
import ReleasesFactory from './models/releasesFactory';
import OAuthClientsFactory from './models/oauthClientsFactory';
import RedisHelper from './redisHelper';
import { appendSsoRoutes } from './sso';
import { appendGitHubRoutes } from './integrations/github';
import { appendAiAssistantRoutes } from './services/askAi';
import { appendMCPRoutes } from './integrations/mcp';
import { appendOAuthRoutes } from './oauth';

/**
 * Option to enable playground
 */
const PLAYGROUND_ENABLE = process.env.PLAYGROUND_ENABLE === 'true';

/**
 * @typedef Context
 * @property {Object} user - current user
 * @property {String} user.id - current user id
 */

/**
 * Hawk API server
 */
class HawkAPI {
  /**
   * Port to listen for requests
   */
  private serverPort = +(process.env.PORT || 4000);

  /**
   * Port to serve metrics endpoint
   */
  private metricsPort = +(process.env.METRICS_PORT || 9090);

  /**
   * Express application
   */
  private app = express();

  /**
   * Apollo GraphQL server
   */
  private server: ApolloServer;

  /**
   * NodeJS http server
   */
  private readonly httpServer: http.Server;

  /**
   * Creates an instance of HawkAPI.
   * Requires PORT and MONGO_URL env vars to be set.
   */
  constructor() {
    /**
     * Allow CORS requests.
     */
    this.app.use(async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', `${process.env.GARAGE_URL}`);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS,POST,PUT');
      res.setHeader('Access-Control-Allow-Headers', 'Access-Control-Allow-Headers, Origin,Accept, X-Requested-With, Content-Type, Access-Control-Request-Method, Access-Control-Request-Headers, Authorization');
      next();
    });

    /**
     * Add metrics middleware to track HTTP requests
     */
    this.app.use(metricsMiddleware);

    this.app.use(express.json());

    /**
     * Setup request logger with custom formatters (GraphQL operation name support)
     */
    this.app.use(requestLogger);
    this.app.use(bodyParser.urlencoded({ extended: false }));
    this.app.use('/static', express.static(`./static`));

    /**
     * Add context to the express request object to use its methods in any requests
     */
    this.app.use(async (req, res, next) => {
      req.context = await HawkAPI.createContext({ req } as ExpressContext);
      next();
    });

    const billing = new Billing();

    billing.appendRoutes(this.app);

    this.server = new ApolloServer({
      schema,
      debug: process.env.NODE_ENV === 'development',
      // csrfPrevention: true,
      introspection: PLAYGROUND_ENABLE,
      plugins: [
        process.env.NODE_ENV === 'production'
          ? ApolloServerPluginLandingPageDisabled()
          : ApolloServerPluginLandingPageGraphQLPlayground(),
        graphqlMetricsPlugin,
      ],
      context: ({ req }): ResolverContextBase => req.context,
      formatError: (error): GraphQLError => {
        if (error.originalError instanceof NonCriticalError) {
          return error;
        }
        console.error(error.originalError);

        if (error.originalError instanceof Error) {
          HawkCatcher.send(error.originalError);
        }

        return error;
      },
    });

    /**
     * In apollo-server-express integration it is necessary to use existing HTTP server to use GraphQL subscriptions
     * {@see https://www.apollographql.com/docs/apollo-server/features/subscriptions/#subscriptions-with-additional-middleware}
     */
    this.httpServer = http.createServer(this.app);
  }

  /**
   * Creates factories to work with models
   * @param dataLoaders - dataLoaders for fetching data form database
   * @returns factories object
   */
  private static setupFactories(dataLoaders: DataLoaders): ContextFactories {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const usersFactory = new UsersFactory(mongo.databases.hawk!, dataLoaders);

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const workspacesFactory = new WorkspacesFactory(mongo.databases.hawk!, dataLoaders);

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const projectsFactory = new ProjectsFactory(mongo.databases.hawk!, dataLoaders);

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const plansFactory = new PlansFactory(mongo.databases.hawk!, dataLoaders);

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const businessOperationsFactory = new BusinessOperationsFactory(mongo.databases.hawk!, dataLoaders);

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const releasesFactory = new ReleasesFactory(mongo.databases.events!);

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const oauthFactory = new OAuthClientsFactory(mongo.databases.hawk!);

    return {
      usersFactory,
      workspacesFactory,
      projectsFactory,
      plansFactory,
      businessOperationsFactory,
      releasesFactory,
      oauthFactory,
    };
  }

  /**
   * Creates request context
   * @param req - Express request
   * @param connection - websocket connection (for subscriptions)
   */
  private static async createContext({ req }: ExpressContext): Promise<ResolverContextBase> {
    let userId: string | undefined;
    let isAccessTokenExpired = false;

    const authorizationHeader = req.headers.authorization;

    if (
      authorizationHeader &&
      /^Bearer [a-z0-9-_+/=]+\.[a-z0-9-_+/=]+\.[a-z0-9-_+/=]+$/i.test(
        authorizationHeader
      )
    ) {
      const accessToken = authorizationHeader.slice(7);

      try {
        const data = await jwt.verify(accessToken, process.env.JWT_SECRET_ACCESS_TOKEN as Secret) as UserJWTData;

        userId = data.userId;
      } catch (err) {
        if (err instanceof jwt.TokenExpiredError) {
          isAccessTokenExpired = true;
        }
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const dataLoader = new DataLoaders(mongo.databases.hawk!);

    /**
     * Initializing accounting SDK
     * Checking env variables
     * If at least one path is not transmitted, the variable tlsVerify is undefined
     */
    /*
     * const accounting = new Accounting({
     *   baseURL: `${process.env.CODEX_ACCOUNTING_URL}`,
     *   tlsVerify,
     * });
     */

    return {
      factories: HawkAPI.setupFactories(dataLoader),
      user: {
        id: userId,
        accessTokenExpired: isAccessTokenExpired,
      },
      // accounting,
    };
  }

  /**
   * Start API server
   */
  public async start(): Promise<void> {
    await mongo.setupConnections();
    await rabbitmq.setupConnections();

    // Initialize Redis singleton with auto-reconnect
    const redis = RedisHelper.getInstance();

    await redis.initialize();

    this.registerShutdownHandlers(redis);

    /**
     * Setup shared factories for SSO and GitHub integration routes
     * These endpoints don't require per-request DataLoaders isolation,
     * so we can reuse the same factories instance
     * Created here to avoid duplication with createContext
     */
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const sharedDataLoaders = new DataLoaders(mongo.databases.hawk!);
    const sharedFactories = HawkAPI.setupFactories(sharedDataLoaders);

    /**
     * Append SSO routes to Express app using shared factories
     * Note: This must be called after database connections are established
     */
    appendSsoRoutes(this.app, sharedFactories);

    /**
     * Append GitHub integration routes to Express app using shared factories
     * Note: This must be called after database connections are established
     */
    appendGitHubRoutes(this.app, sharedFactories);

    /**
     * Append AI assistant route to Express app
     */
    appendAiAssistantRoutes(this.app);

    /**
     * Append OAuth routes to Express app
     * Note: This must be called after database connections are established
     */
    appendOAuthRoutes(this.app, sharedFactories);

    /**
     * Append MCP integration routes to Express app using shared factories
     * Note: This must be called after database connections are established
     */
    appendMCPRoutes(this.app, sharedFactories);

    await this.server.start();
    this.app.use(graphqlUploadExpress());
    this.server.applyMiddleware({ app: this.app });

    // Start metrics server on separate port
    const metricsApp = createMetricsServer();

    metricsApp.listen(this.metricsPort, () => {
      console.log(
        `📊 Metrics server ready at http://localhost:${this.metricsPort}/metrics`
      );
    });

    return new Promise((resolve) => {
      this.httpServer.listen({ port: this.serverPort }, () => {
        console.log(
          `🚀 Server ready at http://localhost:${this.serverPort}${this.server.graphqlPath
          }`
        );
        resolve();
      });
    });
  }

  /**
   * Closes HTTP, Mongo and Redis connections on SIGINT/SIGTERM.
   *
   * @param redis - Redis helper to close on shutdown
   */
  private registerShutdownHandlers(redis: RedisHelper): void {
    let shuttingDown = false;

    const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      console.log(`[Shutdown] ${signal} received, closing connections`);

      await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
      await Promise.allSettled([mongo.closeConnections(), redis.close()]);

      process.exit(0);
    };

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }
}

export default HawkAPI;
