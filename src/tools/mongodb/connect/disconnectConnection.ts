import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { OperationType, ToolArgs } from "../../tool.js";
import { MongoDBToolBase } from "../mongodbTool.js";
import { CONNECTION_NAME_PATTERN } from "../../../common/config/userConfig.js";
import { ErrorCodes, MongoDBError } from "../../../common/errors.js";

export class DisconnectConnectionTool extends MongoDBToolBase {
    static toolName = "disconnect-connection";
    static operationType: OperationType = "connect";
    public description = "Close a named MongoDB connection while retaining it for later reconnection.";
    public argsShape = {
        connectionName: z
            .string()
            .regex(CONNECTION_NAME_PATTERN)
            .optional()
            .describe("Connection to disconnect; defaults to the active connection"),
    };

    protected override async execute({ connectionName }: ToolArgs<typeof this.argsShape>): Promise<CallToolResult> {
        const name = connectionName ?? this.session.currentConnectionName;
        if (!name) {
            throw new MongoDBError(ErrorCodes.NotConnectedToMongoDB, "There is no active MongoDB connection.");
        }
        if (!this.session.connectionManager.listConnections().some((connection) => connection.name === name)) {
            throw new Error(`Connection '${name}' was not found. Use list-connections to see available names.`);
        }
        await this.session.connectionManager.disconnectConnection(name);
        return { content: [{ type: "text", text: `Disconnected MongoDB connection '${name}'.` }] };
    }
}
