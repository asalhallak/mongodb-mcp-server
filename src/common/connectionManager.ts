import { EventEmitter } from "events";
import { MongoServerError } from "mongodb";
import { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";
import { generateConnectionInfoFromCliArgs, type ConnectionInfo } from "@mongosh/arg-parser";
import type { DeviceId } from "../helpers/deviceId.js";
import { CONNECTION_NAME_PATTERN, type UserConfig } from "./config/userConfig.js";
import { MongoDBError, ErrorCodes } from "./errors.js";
import { type LoggerBase, LogId } from "./logging/index.js";
import { packageInfo } from "./packageInfo.js";
import { type AppNameComponents, setAppNameParamIfMissing } from "../helpers/connectionOptions.js";
import {
    getConnectionStringInfo,
    type ConnectionStringInfo,
    type AtlasClusterConnectionInfo,
} from "./connectionInfo.js";

export type { ConnectionStringInfo, ConnectionStringAuthType, AtlasClusterConnectionInfo } from "./connectionInfo.js";

export interface ConnectionSettings extends Omit<ConnectionInfo, "driverOptions"> {
    driverOptions?: ConnectionInfo["driverOptions"];
    atlas?: AtlasClusterConnectionInfo;
    connectionName?: string;
    source?: ConnectionSource;
}

export type ConnectionTag = "connected" | "connecting" | "disconnected" | "errored";
export type OIDCConnectionAuthType = "oidc-auth-flow" | "oidc-device-flow";
export type ConnectionSource = "configured" | "runtime" | "atlas" | "atlas-local";

export interface ConnectionSummary {
    name: string;
    status: ConnectionTag;
    isActive: boolean;
    source: ConnectionSource;
    connectionStringInfo?: ConnectionStringInfo;
    connectedAtlasCluster?: AtlasClusterConnectionInfo;
}

export interface ConnectionState {
    tag: ConnectionTag;
    connectionStringInfo?: ConnectionStringInfo;
    connectedAtlasCluster?: AtlasClusterConnectionInfo;
}

const SEARCH_PROBE_COLLECTION_NAME = "test";

/** See https://github.com/mongodb/mongo/blob/master/src/mongo/base/error_codes.yml (SearchNotEnabled). */
const MONGODB_SEARCH_NOT_ENABLED_ERROR_CODE = 31082;

export const defaultDriverOptions: ConnectionInfo["driverOptions"] = {
    readConcern: {
        level: "local",
    },
    readPreference: "secondaryPreferred",
    writeConcern: {
        w: "majority",
    },
    timeoutMS: 30_000,
    proxy: { useEnvironmentVariableProxies: true },
    applyProxyToOIDC: true,
};

export class ConnectionStateConnected implements ConnectionState {
    public tag = "connected" as const;

    constructor(
        public serviceProvider: NodeDriverServiceProvider,
        public connectionStringInfo?: ConnectionStringInfo,
        public connectedAtlasCluster?: AtlasClusterConnectionInfo
    ) {}

    private _isSearchSupported?: boolean;

    public async isSearchSupported(logger: LoggerBase): Promise<boolean> {
        if (this._isSearchSupported === undefined) {
            this._isSearchSupported = await this.probeSearchCapability(logger);
        }

        return this._isSearchSupported;
    }

    private async probeSearchCapability(logger: LoggerBase): Promise<boolean> {
        const databases = await this.buildSearchProbeDatabaseCandidates(logger);

        for (const databaseName of databases) {
            try {
                await this.serviceProvider.getSearchIndexes(databaseName, SEARCH_PROBE_COLLECTION_NAME);
                logger.debug({
                    id: LogId.searchCapabilityProbe,
                    context: "ConnectionStateConnected",
                    message: "Atlas Search capability probe succeeded",
                });
                return true;
            } catch (probeError: unknown) {
                if (
                    probeError instanceof MongoServerError &&
                    (probeError.code === MONGODB_SEARCH_NOT_ENABLED_ERROR_CODE ||
                        probeError.codeName === "SearchNotEnabled")
                ) {
                    logger.debug({
                        id: LogId.searchCapabilityProbe,
                        context: "ConnectionStateConnected",
                        message: "Atlas Search capability probe: search not enabled on cluster",
                    });

                    return false;
                }

                logger.debug({
                    id: LogId.searchCapabilityProbe,
                    context: "ConnectionStateConnected",
                    message: "Atlas Search capability probe: inconclusive error for database candidate, trying next",
                });
            }
        }

        logger.debug({
            id: LogId.searchCapabilityProbe,
            context: "ConnectionStateConnected",
            message: "Atlas Search capability probe: no success and no SearchNotEnabled; assuming search is supported",
        });

        return true;
    }

    /**
     * Build an ordered list of database names to try for the search index probe.
     * Prefers the driver's initial database from the connection string (when not
     * a system DB), then other non-system databases from listDatabases, then the
     * fallback #mongodb-mcp database.
     */
    private async buildSearchProbeDatabaseCandidates(logger: LoggerBase): Promise<string[]> {
        type ListDatabasesDocument = { databases?: { name?: string }[] };
        let listedNames: string[] = [];
        try {
            const raw = (await this.serviceProvider.listDatabases("")) as ListDatabasesDocument;
            const rows = raw.databases;
            if (Array.isArray(rows)) {
                listedNames = rows
                    .map((row) => row.name)
                    .filter((name): name is string => typeof name === "string" && name.length > 0);
            }
        } catch {
            logger.debug({
                id: LogId.searchCapabilityProbe,
                context: "ConnectionStateConnected",
                message: "listDatabases failed while building Atlas Search probe candidates",
            });
        }

        // System databases that should be skipped when searching for accessible databases
        const SYSTEM_DATABASES = new Set(["admin", "local", "config"]);

        const nonSystem = listedNames
            .filter((name) => !SYSTEM_DATABASES.has(name))
            .slice(0, 10)
            .sort((a, b) => a.localeCompare(b));

        const result = new Set<string>();
        const initialDb = this.serviceProvider.initialDb;
        if (initialDb.length > 0 && !SYSTEM_DATABASES.has(initialDb)) {
            result.add(initialDb);
        }

        for (const name of nonSystem) {
            result.add(name);
        }

        result.add("#mongodb-mcp");

        return [...result];
    }
}

export interface ConnectionStateConnecting extends ConnectionState {
    tag: "connecting";
    serviceProvider: Promise<NodeDriverServiceProvider>;
    oidcConnectionType: OIDCConnectionAuthType;
    oidcLoginUrl?: string;
    oidcUserCode?: string;
}

export interface ConnectionStateDisconnected extends ConnectionState {
    tag: "disconnected";
}

export interface ConnectionStateErrored extends ConnectionState {
    tag: "errored";
    errorReason: string;
}

export type AnyConnectionState =
    | ConnectionStateConnected
    | ConnectionStateConnecting
    | ConnectionStateDisconnected
    | ConnectionStateErrored;

export interface ConnectionManagerEvents {
    "connection-request": [AnyConnectionState];
    "connection-success": [ConnectionStateConnected];
    "connection-time-out": [ConnectionStateErrored];
    "connection-close": [ConnectionStateDisconnected];
    "connection-error": [ConnectionStateErrored];
    close: [AnyConnectionState];
}

export abstract class ConnectionManager {
    public clientName: string;
    protected readonly _events: EventEmitter<ConnectionManagerEvents>;
    readonly events: Pick<EventEmitter<ConnectionManagerEvents>, "on" | "off" | "once">;
    private state: AnyConnectionState;

    constructor() {
        this.clientName = "unknown";
        this.events = this._events = new EventEmitter<ConnectionManagerEvents>();
        this.state = { tag: "disconnected" };
    }

    get currentConnectionState(): AnyConnectionState {
        return this.state;
    }

    get currentConnectionName(): string | undefined {
        return this.state.tag === "disconnected" ? undefined : "default";
    }

    listConnections(): ConnectionSummary[] {
        return this.currentConnectionName
            ? [
                  {
                      name: this.currentConnectionName,
                      status: this.currentConnectionState.tag,
                      isActive: true,
                      source: "runtime",
                      connectionStringInfo: this.currentConnectionState.connectionStringInfo,
                      connectedAtlasCluster: this.currentConnectionState.connectedAtlasCluster,
                  },
              ]
            : [];
    }

    activateConnection(name: string): Promise<AnyConnectionState> {
        if (name === this.currentConnectionName) {
            return Promise.resolve(this.currentConnectionState);
        }
        return Promise.reject(
            new MongoDBError(ErrorCodes.NotConnectedToMongoDB, `Connection '${name}' was not found.`)
        );
    }

    async disconnectConnection(name: string): Promise<ConnectionStateDisconnected | ConnectionStateErrored> {
        if (name !== this.currentConnectionName) {
            throw new MongoDBError(ErrorCodes.NotConnectedToMongoDB, `Connection '${name}' was not found.`);
        }
        return await this.disconnect();
    }

    async removeConnection(name: string): Promise<void> {
        await this.disconnectConnection(name);
    }

    protected changeState<Event extends keyof ConnectionManagerEvents, State extends ConnectionManagerEvents[Event][0]>(
        event: Event,
        newState: State
    ): State {
        this.state = newState;
        // TypeScript doesn't seem to be happy with the spread operator and generics
        // eslint-disable-next-line
        this._events.emit(event, ...([newState] as any));
        return newState;
    }

    setClientName(clientName: string): void {
        this.clientName = clientName;
    }

    abstract connect(settings: ConnectionSettings): Promise<AnyConnectionState>;
    abstract disconnect(): Promise<ConnectionStateDisconnected | ConnectionStateErrored>;
    abstract close(): Promise<void>;
}

/**
 * Default {@link ConnectionManager} implementation used by the MongoDB MCP
 * server.
 *
 * Establishes and tears down MongoDB connections via mongosh's
 * NodeDriverServiceProvider, applying MCP-specific defaults such as the
 * `appName` (composed from package info, device id and client name) and driver
 * options (read/write concerns, proxy and OIDC settings).
 *
 * Tracks connection lifecycle as an {@link AnyConnectionState} and emits
 * `connection-request`, `connection-success`, `connection-error`,
 * `connection-close` and `close` events on {@link ConnectionManager.events}.
 * For OIDC connection strings it stays in the `connecting` state until the OIDC
 * plugin reports auth success or failure (via the shared event bus), surfacing
 * device-flow verification URL and user code when applicable.
 */
export class MCPConnectionManager extends ConnectionManager {
    private deviceId: DeviceId;
    private readonly connections = new Map<
        string,
        { settings: ConnectionSettings; source: ConnectionSource; state: AnyConnectionState; bus?: EventEmitter }
    >();
    private readonly connectionOperations = new Map<string, Promise<AnyConnectionState>>();
    private activeConnectionName?: string;
    private readonly injectedBus?: EventEmitter;

    /**
     * @param userConfig - Active user configuration; used when classifying the
     * connection string (e.g. Atlas vs. local).
     * @param logger - Logger used for OIDC and disconnect diagnostics.
     * @param deviceId - Provider of the stable device identifier embedded in
     * the connection's `appName`.
     * @param bus - Optional event emitter shared with the OIDC plugin to
     * receive `mongodb-oidc-plugin:auth-*` notifications. A fresh emitter is
     * created when omitted.
     */
    constructor(
        private userConfig: UserConfig,
        private logger: LoggerBase,
        deviceId: DeviceId,
        bus?: EventEmitter
    ) {
        super();
        this.injectedBus = bus;
        this.deviceId = deviceId;

        if (userConfig.connectionString) {
            this.registerConfiguredConnection("default", userConfig.connectionString);
        }
        for (const [name, connectionString] of Object.entries(userConfig.connectionStrings ?? {})) {
            this.registerConfiguredConnection(name, connectionString);
        }
    }

    override get currentConnectionName(): string | undefined {
        return this.activeConnectionName;
    }

    override listConnections(): ConnectionSummary[] {
        return [...this.connections.entries()].map(([name, connection]) => ({
            name,
            status: connection.state.tag,
            isActive: name === this.activeConnectionName,
            source: connection.source,
            connectionStringInfo: connection.state.connectionStringInfo,
            connectedAtlasCluster: connection.state.connectedAtlasCluster,
        }));
    }

    private registerConfiguredConnection(name: string, connectionString: string): void {
        this.connections.set(name, {
            settings: { connectionString, connectionName: name, source: "configured" },
            source: "configured",
            state: { tag: "disconnected" },
        });
    }

    /**
     * Opens or replaces a named MongoDB connection from the supplied
     * {@link ConnectionSettings}. Other named connections remain open.
     *
     * Resolves to a `connected` state for non-OIDC auth and to a `connecting`
     * state for OIDC flows (which transition to `connected` once the OIDC
     * plugin reports success on the shared event bus). On failure, transitions
     * to an `errored` state and throws a {@link MongoDBError} with either
     * {@link ErrorCodes.MisconfiguredConnectionString} or
     * {@link ErrorCodes.NotConnectedToMongoDB}.
     */
    override async connect(settings: ConnectionSettings): Promise<AnyConnectionState> {
        const name = settings.connectionName ?? "default";
        const previousOperation = this.connectionOperations.get(name) ?? Promise.resolve(this.currentConnectionState);
        const operation = previousOperation
            .catch(() => this.currentConnectionState)
            .then(() => this.connectInternal(settings));
        this.connectionOperations.set(name, operation);
        try {
            return await operation;
        } finally {
            if (this.connectionOperations.get(name) === operation) {
                this.connectionOperations.delete(name);
            }
        }
    }

    private async connectInternal(settings: ConnectionSettings): Promise<AnyConnectionState> {
        const name = settings.connectionName ?? "default";
        if (!CONNECTION_NAME_PATTERN.test(name)) {
            throw new MongoDBError(ErrorCodes.MisconfiguredConnectionString, `Invalid connection name '${name}'.`);
        }
        const source = settings.source ?? "runtime";
        const previous = this.connections.get(name);
        this._events.emit("connection-request", this.currentConnectionState);

        let serviceProvider: Promise<NodeDriverServiceProvider>;
        let connectionStringInfo: ConnectionStringInfo = { authType: "scram", hostType: "unknown" };
        const bus = this.injectedBus ?? new EventEmitter();

        try {
            settings = { ...settings };
            const appNameComponents: AppNameComponents = {
                appName: `${packageInfo.mcpServerName} ${packageInfo.version}`,
                deviceId: this.deviceId.get(),
                clientName: this.clientName,
            };

            settings.connectionString = await setAppNameParamIfMissing({
                connectionString: settings.connectionString,
                components: appNameComponents,
            });

            const connectionInfo: ConnectionInfo = settings.driverOptions
                ? {
                      connectionString: settings.connectionString,
                      driverOptions: settings.driverOptions,
                  }
                : generateConnectionInfoFromCliArgs({
                      ...defaultDriverOptions,
                      /** TODO: Currently we're passing the entire user config to make it apply the mongosh CLI commands that were passed in. We should consider seperating the fields in the future. */
                      ...this.userConfig,
                      connectionSpecifier: settings.connectionString,
                  });

            if (connectionInfo.driverOptions.oidc) {
                connectionInfo.driverOptions.oidc.allowedFlows ??= ["auth-code"];
                connectionInfo.driverOptions.oidc.notifyDeviceFlow ??= (flowInfo: {
                    verificationUrl: string;
                    userCode: string;
                }): void => this.onOidcNotifyDeviceFlow(name, flowInfo);
            }

            connectionInfo.driverOptions.proxy ??= { useEnvironmentVariableProxies: true };
            connectionInfo.driverOptions.applyProxyToOIDC ??= true;

            connectionStringInfo = getConnectionStringInfo(
                connectionInfo.connectionString,
                this.userConfig,
                settings.atlas
            );

            serviceProvider = NodeDriverServiceProvider.connect(
                connectionInfo.connectionString,
                {
                    productDocsLink: "https://github.com/mongodb-js/mongodb-mcp-server/",
                    productName: "MongoDB MCP",
                    ...connectionInfo.driverOptions,
                },
                undefined,
                bus
            );
        } catch (error: unknown) {
            const errorReason = error instanceof Error ? error.message : `${error as string}`;
            const errorState: ConnectionStateErrored = {
                tag: "errored",
                errorReason,
                connectionStringInfo,
                connectedAtlasCluster: settings.atlas,
            };
            if (previous) {
                this.connections.set(name, previous);
            } else {
                this.connections.set(name, { settings, source, state: errorState, bus });
            }
            if (!this.activeConnectionName) {
                this.changeState("connection-error", errorState);
            } else {
                this._events.emit("connection-error", errorState);
            }
            throw new MongoDBError(ErrorCodes.MisconfiguredConnectionString, errorReason);
        }

        try {
            if (connectionStringInfo.authType.startsWith("oidc")) {
                const connectingState: ConnectionStateConnecting = {
                    tag: "connecting",
                    serviceProvider,
                    connectedAtlasCluster: settings.atlas,
                    connectionStringInfo,
                    oidcConnectionType: connectionStringInfo.authType as OIDCConnectionAuthType,
                };
                this.connections.set(name, { settings, source, state: connectingState, bus });
                this.activeConnectionName = name;
                this.attachOidcListeners(name, bus);
                return this.changeState("connection-request", connectingState);
            }

            const connectedState = new ConnectionStateConnected(
                await serviceProvider,
                connectionStringInfo,
                settings.atlas
            );
            if (previous) {
                try {
                    await this.closeState(previous.state);
                } catch (error: unknown) {
                    this.logger.warning({
                        id: LogId.mongodbDisconnectFailure,
                        context: "ConnectionManager",
                        message: `Connected replacement '${name}', but closing its previous provider failed: ${String(error)}`,
                    });
                }
                if (previous.state.tag === "connected" || previous.state.tag === "connecting") {
                    this._events.emit("connection-close", { tag: "disconnected" });
                }
            }
            this.connections.set(name, { settings, source, state: connectedState, bus });
            this.activeConnectionName = name;
            return this.changeState("connection-success", connectedState);
        } catch (error: unknown) {
            const errorReason = error instanceof Error ? error.message : `${error as string}`;
            const errorState: ConnectionStateErrored = {
                tag: "errored",
                errorReason,
                connectionStringInfo,
                connectedAtlasCluster: settings.atlas,
            };
            if (previous) {
                this.connections.set(name, previous);
            } else {
                this.connections.set(name, { settings, source, state: errorState, bus });
            }
            if (!this.activeConnectionName) {
                this.changeState("connection-error", errorState);
            } else {
                this._events.emit("connection-error", errorState);
            }
            throw new MongoDBError(ErrorCodes.NotConnectedToMongoDB, errorReason);
        }
    }

    override async activateConnection(name: string): Promise<AnyConnectionState> {
        const connection = this.connections.get(name);
        if (!connection) {
            throw new MongoDBError(ErrorCodes.NotConnectedToMongoDB, `Connection '${name}' was not found.`);
        }
        if (connection.state.tag === "connected" || connection.state.tag === "connecting") {
            this.activeConnectionName = name;
            return this.changeState(
                connection.state.tag === "connected" ? "connection-success" : "connection-request",
                connection.state
            );
        }
        return await this.connect({ ...connection.settings, connectionName: name, source: connection.source });
    }

    /**
     * Closes the underlying NodeDriverServiceProvider (awaiting it first when
     * the manager is still in the `connecting` state) and emits
     * `connection-close`. No-op when already `disconnected` or `errored`, in
     * which case the current state is returned as-is.
     */
    override async disconnect(): Promise<ConnectionStateDisconnected | ConnectionStateErrored> {
        if (!this.activeConnectionName) {
            return { tag: "disconnected" };
        }
        return await this.disconnectConnection(this.activeConnectionName);
    }

    override async disconnectConnection(name: string): Promise<ConnectionStateDisconnected | ConnectionStateErrored> {
        const connection = this.connections.get(name);
        if (!connection) {
            throw new MongoDBError(ErrorCodes.NotConnectedToMongoDB, `Connection '${name}' was not found.`);
        }

        if (connection.state.tag === "errored") {
            return connection.state;
        }

        await this.closeState(connection.state);
        const disconnectedState: ConnectionStateDisconnected = {
            tag: "disconnected",
            connectionStringInfo: connection.state.connectionStringInfo,
            connectedAtlasCluster: connection.state.connectedAtlasCluster,
        };
        connection.state = disconnectedState;
        if (this.activeConnectionName === name) {
            this.activeConnectionName = undefined;
            return this.changeState("connection-close", disconnectedState);
        }
        this._events.emit("connection-close", disconnectedState);
        return disconnectedState;
    }

    override async removeConnection(name: string): Promise<void> {
        const connection = this.connections.get(name);
        if (!connection) {
            throw new MongoDBError(ErrorCodes.NotConnectedToMongoDB, `Connection '${name}' was not found.`);
        }
        await this.closeState(connection.state);
        this.connections.delete(name);
        if (this.activeConnectionName === name) {
            this.activeConnectionName = undefined;
            this.changeState("connection-close", { tag: "disconnected" });
        }
    }

    /**
     * Permanently shuts the manager down: best-effort disconnect (errors are
     * logged, not thrown) followed by emission of the `close` event with the
     * final connection state.
     */
    override async close(): Promise<void> {
        try {
            const closeResults = await Promise.allSettled(
                [...this.connections.values()].map((connection) => this.closeState(connection.state))
            );
            for (const result of closeResults) {
                if (result.status === "rejected") {
                    this.logger.error({
                        id: LogId.mongodbDisconnectFailure,
                        context: "ConnectionManager",
                        message: `Error when closing MongoDB connection: ${String(result.reason)}`,
                    });
                }
            }
            this.connections.clear();
            this.activeConnectionName = undefined;
            this.changeState("connection-close", { tag: "disconnected" });
        } catch (err: unknown) {
            const error = err instanceof Error ? err : new Error(String(err));
            this.logger.error({
                id: LogId.mongodbDisconnectFailure,
                context: "ConnectionManager",
                message: `Error when closing ConnectionManager: ${error.message}`,
            });
        } finally {
            this._events.emit("close", this.currentConnectionState);
        }
    }

    private async closeState(state: AnyConnectionState): Promise<void> {
        if (state.tag === "connected") {
            await state.serviceProvider.close?.();
        } else if (state.tag === "connecting") {
            await (await state.serviceProvider).close?.();
        }
    }

    private attachOidcListeners(name: string, bus: EventEmitter): void {
        bus.once("mongodb-oidc-plugin:auth-failed", (error: unknown) => {
            void this.disconnectOnOidcError(name, error);
        });
        bus.once("mongodb-oidc-plugin:auth-succeeded", () => {
            void this.onOidcAuthSucceeded(name);
        });
    }

    private async onOidcAuthSucceeded(name: string): Promise<void> {
        const connection = this.connections.get(name);
        if (connection?.state.tag === "connecting") {
            const connectedState = new ConnectionStateConnected(
                await connection.state.serviceProvider,
                connection.state.connectionStringInfo,
                connection.state.connectedAtlasCluster
            );
            connection.state = connectedState;
            if (this.activeConnectionName === name) {
                this.changeState("connection-success", connectedState);
            } else {
                this._events.emit("connection-success", connectedState);
            }
        }

        this.logger.info({
            id: LogId.oidcFlow,
            context: "mongodb-oidc-plugin:auth-succeeded",
            message: "Authenticated successfully.",
        });
    }

    private onOidcNotifyDeviceFlow(name: string, flowInfo: { verificationUrl: string; userCode: string }): void {
        const connection = this.connections.get(name);
        if (connection?.state.tag === "connecting") {
            const state: ConnectionStateConnecting = {
                ...connection.state,
                tag: "connecting",
                connectionStringInfo: {
                    ...(connection.state.connectionStringInfo as ConnectionStringInfo),
                    authType: "oidc-device-flow",
                },
                oidcLoginUrl: flowInfo.verificationUrl,
                oidcUserCode: flowInfo.userCode,
            };
            connection.state = state;
            if (this.activeConnectionName === name) {
                this.changeState("connection-request", state);
            }
        }

        this.logger.info({
            id: LogId.oidcFlow,
            context: "mongodb-oidc-plugin:notify-device-flow",
            message: "OIDC Flow changed automatically to device flow.",
        });
    }

    private async disconnectOnOidcError(name: string, error: unknown): Promise<void> {
        try {
            await this.disconnectConnection(name);
        } catch (error: unknown) {
            this.logger.warning({
                id: LogId.oidcFlow,
                context: "disconnectOnOidcError",
                message: String(error),
            });
        } finally {
            const connection = this.connections.get(name);
            const errorState: ConnectionStateErrored = { tag: "errored", errorReason: String(error) };
            if (connection) {
                connection.state = errorState;
            }
            if (this.activeConnectionName === name || !this.activeConnectionName) {
                this.changeState("connection-error", errorState);
            } else {
                this._events.emit("connection-error", errorState);
            }
        }
    }
}

/**
 * Consumers of MCP server library have option to bring their own connection
 * management if they need to. To support that, we enable injecting connection
 * manager implementation through a factory function.
 */
export type ConnectionManagerFactoryFn = (createParams: {
    logger: LoggerBase;
    deviceId: DeviceId;
    userConfig: UserConfig;
}) => Promise<ConnectionManager>;

export const defaultCreateConnectionManager: ConnectionManagerFactoryFn = ({ logger, deviceId, userConfig }) => {
    return Promise.resolve(new MCPConnectionManager(userConfig, logger, deviceId));
};
