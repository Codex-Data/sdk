import { TypedDocumentNode } from "@graphql-typed-document-node/core";
import { GraphQLClient, Variables } from "graphql-request";
import {
  Client as GraphQLWsClient,
  createClient,
  ExecutionResult,
  Sink,
} from "graphql-ws";
import WebSocket from "isomorphic-ws";

import { subscribeWithCommitments } from "./commitmentSubscription";
import {
  createEdgeClient,
  edgeUrlForNetwork,
  prepareEdgeSubscription,
  SubscriptionOptions,
} from "./edge";
import { invariant } from "./invariant";
import { Mutation } from "./Mutation";
import { Query } from "./Query";
import { Subscribe } from "./Subscribe";
import { SDK_VERSION } from "./version";

export type CleanupFunction = () => void;

export type ApiConfig = {
  // https://graph.codex.io/graphql
  apiUrl: string;

  // wss://graph.codex.io/graphql
  apiRealtimeUrl: string;

  // Optional deployment override for all edge transports.
  apiEdgeUrl?: string;

  // true if you want to connect a websocket, sometimes useful to turn this off in certain environments
  ws?: boolean;

  // Add static headers to the http requests
  headers?: Record<string, string>;

  // Add static headers to the ws requests
  wsHeaders?: Record<string, string>;

  // Use this to apply dynamic headers to the requests
  applyHeaders?: () => Promise<Record<string, string>>;

  // Use this to override the default fetch implementation.
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

const defaultConfig: ApiConfig = {
  apiUrl: `https://graph.codex.io/graphql`,
  apiRealtimeUrl: `wss://graph.codex.io/graphql`,
  ws: true,
};

const clientIdentity = {
  "graphql-client-name": "@codex-data/sdk",
  "graphql-client-version": SDK_VERSION,
};

const CODEX_API_URL = /^https:\/\/([a-z0-9-]+\.)*codex\.io(\/|$)/i;

export class Codex {
  private client: GraphQLClient;
  private wsClient: GraphQLWsClient | undefined;
  private edgeWsClients = new Map<string, GraphQLWsClient>();
  private disposed = false;
  public queries: Query;
  public mutations: Mutation;
  public subscriptions: Subscribe;

  /**
   * @param apiKey - The api key to use for the requests.
   * @param apiConfig - The configuration to use for the requests.
   */
  constructor(
    private apiKey: string,
    private apiConfig?: Partial<ApiConfig>,
  ) {
    const config = this.parseConfig(this.apiConfig ?? {});
    this.queries = new Query(this);
    this.mutations = new Mutation(this);
    this.subscriptions = new Subscribe(this);

    this.client = this.createGraphQLClient(config);
    this.wsClient = this.createWebsocketClient(config);

    this.wsClient?.on("error", (error) => {
      console.error("Websocket error: ", error);
    });
  }

  private parseConfig(config: Partial<ApiConfig>) {
    invariant(this.apiKey, "apiKey must be defined");
    // An option passed as undefined (e.g. `apiUrl: process.env.CODEX_API_URL`
    // with the variable unset) keeps its default instead of replacing it.
    const defined = Object.fromEntries(
      Object.entries(config).filter(([, value]) => value !== undefined),
    );
    return Object.assign({}, defaultConfig, defined) as ApiConfig;
  }

  private createGraphQLClient(config: ApiConfig) {
    return new GraphQLClient(config.apiUrl, {
      method: "POST",
      headers: new Headers({
        "Content-Type": "application/json",
        Authorization: this.apiKey,
        "X-Apollo-Operation-Name": "query",
        ...(CODEX_API_URL.test(config.apiUrl) ? clientIdentity : {}),
        ...config.headers,
      }),
      fetch: config.fetch,
    });
  }

  private websocketOptions(config: ApiConfig) {
    return {
      webSocketImpl: WebSocket,
      keepAlive: 10_000, // ping server every 10 seconds
      url: config.apiRealtimeUrl,
      connectionParams: {
        Authorization: this.apiKey,
        ...clientIdentity,
        ...config.wsHeaders,
      },
    };
  }

  private createWebsocketClient(config: ApiConfig) {
    return config.ws ? createClient(this.websocketOptions(config)) : undefined;
  }

  private async getRequestHeaders() {
    // Get any dynamic headers
    const dynamicHeaders = await this.apiConfig?.applyHeaders?.();
    const staticHeaders = this.apiConfig?.headers;
    const headers = {
      ...staticHeaders,
      ...dynamicHeaders,
    };
    return headers;
  }

  /**
   * Need to update the headers on the websocket connection.
   * This is useful if the api key changes, or you need to modify the connection init params at all.
   * NOTE: it will dispose of the old connection, so all existing subscriptions will be closed.
   */
  public updateConfig(incomingConfig: Partial<ApiConfig>) {
    // If we have an existing websocket connection, dispose of it.
    if (this.wsClient || this.edgeWsClients.size) void this.dispose();
    this.edgeWsClients.clear();
    this.disposed = false;
    this.apiConfig = { ...this.apiConfig, ...incomingConfig };

    // Merge the incoming config with the existing config.
    const config = this.parseConfig(
      Object.assign({}, this.apiConfig, incomingConfig),
    );

    // Create a new websocket connection with the new headers.
    this.wsClient = this.createWebsocketClient(config);
    this.client = this.createGraphQLClient(config);

    this.wsClient?.on("error", (error) => {
      console.error("Websocket error: ", error);
    });
    this.wsClient?.on("closed", (er) => {
      console.log("Websocket closed", er);
    });
    this.wsClient?.on("connecting", () => {
      console.log("Websocket connecting");
    });
  }

  /**
   * Call this to dispose of the websocket connection, and make this class ready for garbage collection.
   * This will also close any open subscriptions.
   *
   * It's useful for when you need to modify some of the configuration, or when you're done with the class.
   */
  public async dispose() {
    this.disposed = true;
    await Promise.all([
      this.wsClient?.dispose(),
      ...Array.from(this.edgeWsClients.values(), (edge) => edge.dispose()),
    ]);
  }

  /**
   * This is the preferred way to execute queries.
   * @param doc - The graphql document node to execute.
   * @param args - The variables to pass to the document.
   * @returns The result of the query.
   */
  public async query<TResults, TVars extends Variables>(
    doc: TypedDocumentNode<TResults, TVars>,
    args: TVars = {} as TVars,
  ) {
    const res = await this.client.request<typeof doc>(
      doc,
      args,
      await this.getRequestHeaders(),
    );
    return res as TResults;
  }

  /**
   * This is functionally the same thing as the `query` method, but it's more expressive.
   * @param doc - The graphql document node to execute.
   * @param args - The variables to pass to the document.
   * @returns The result of the mutation.
   */
  public async mutation<TResults, TVars extends Variables>(
    doc: TypedDocumentNode<TResults, TVars>,
    args: TVars = {} as TVars,
  ) {
    const res = await this.client.request<typeof doc>(
      doc,
      args,
      await this.getRequestHeaders(),
    );
    return res as TResults;
  }

  /**
   * This should be used when you don't want to use graphql libaries to create a document node,
   * and would rather just pass in a string.
   * @param gqlString - The graphql document string to execute.
   * @param args - The variables to pass to the document.
   * @returns The result of the mutation.
   */
  public async send<TResults, V extends Variables = Variables>(
    gqlString: string,
    args: V = {} as V,
  ) {
    const res = await this.client.request<TResults>(
      gqlString,
      args,
      await this.getRequestHeaders(),
    );
    return res;
  }

  /**
   * @param doc - The graphql document string to execute.
   * @param args - The variables to pass to the document.
   * @param sink - The sink to receive the results.
   * @returns A cleanup function to unsubscribe from the subscription.
   */
  public subscribe<
    TResults,
    TVars extends Record<string, unknown> = Record<string, never>,
  >(
    doc: string,
    args: TVars,
    sink: Sink<ExecutionResult<TResults>>,
    options?: SubscriptionOptions,
  ): CleanupFunction {
    if (!this.wsClient) {
      throw new Error("Websocket is not enabled in the config");
    }

    if (this.disposed) throw new Error("SDK has been disposed");
    const payload = { query: doc, variables: args };
    if (!options?.useEdge)
      return this.wsClient.subscribe<TResults>(payload, sink);

    // Validate before creating the edge transport or starting an operation.
    const plan = prepareEdgeSubscription(payload);
    const config = this.parseConfig(this.apiConfig ?? {});
    const url = config.apiEdgeUrl ?? edgeUrlForNetwork(plan.networkId);
    let edge = this.edgeWsClients.get(url);
    if (!edge) {
      edge = createEdgeClient({
        ...this.websocketOptions(config),
        url,
      });
      edge.on("error", (error) => {
        console.error("Websocket error: ", error);
      });
      this.edgeWsClients.set(url, edge);
    }
    return subscribeWithCommitments<TResults>(this.wsClient, edge, plan, sink);
  }
}
