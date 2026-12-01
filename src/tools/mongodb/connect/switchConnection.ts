import z from "zod";
import { type CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { MongoDBToolBase } from "../mongodbTool.js";
import { type ToolArgs, type OperationType } from "../../tool.js";
import type { Server } from "../../../server.js";
import { CONNECTION_NAME_PATTERN } from "../../../common/config/userConfig.js";

export class SwitchConnectionTool extends MongoDBToolBase {
    static toolName = "switch-connection";
    public override description =
        "Switch the active MongoDB connection by name. A legacy connection string may instead be supplied to replace the default connection.";

    public override argsShape = {
        connectionString: z
            .string()
            .optional()
            .describe(
                "MongoDB connection string to switch to (in the mongodb:// or mongodb+srv:// format). If a connection string is not provided, the connection string from the config will be used."
            ),
        connectionName: z
            .string()
            .regex(CONNECTION_NAME_PATTERN)
            .optional()
            .describe("Name of a configured or previously connected MongoDB connection to activate"),
    };

    static operationType: OperationType = "connect";

    public override register(server: Server): boolean {
        if (!this.config.allowRuntimeConnectionStrings) {
            // Only configured connections may be used, so don't offer the
            // connectionString argument to the model at all.
            this.description =
                "Switch the active MongoDB connection to one of the configured connections by name. Use list-connections to see available names.";
            this.argsShape = { connectionName: this.argsShape.connectionName } as typeof this.argsShape;
        }
        return super.register(server);
    }

    protected override async execute({
        connectionString,
        connectionName,
    }: ToolArgs<typeof this.argsShape>): Promise<CallToolResult> {
        if (connectionString !== undefined && !this.config.allowRuntimeConnectionStrings) {
            throw new Error(
                "Connection strings cannot be supplied at runtime. Use connectionName with one of the configured connections."
            );
        }

        if (connectionString && connectionName) {
            throw new Error("Provide either connectionName or connectionString, not both.");
        }

        if (connectionName) {
            if (
                !this.session.connectionManager
                    .listConnections()
                    .some((connection) => connection.name === connectionName)
            ) {
                throw new Error(
                    `Connection '${connectionName}' was not found. Use list-connections to see available names.`
                );
            }
            await this.session.connectionManager.activateConnection(connectionName);
        } else if (typeof connectionString !== "string") {
            await this.session.connectToConfiguredConnection();
        } else {
            await this.session.connectToMongoDB({ connectionString });
        }

        return {
            content: [
                {
                    type: "text",
                    text: `Successfully connected to MongoDB using active connection '${this.session.currentConnectionName ?? "default"}'.`,
                },
            ],
        };
    }
}
