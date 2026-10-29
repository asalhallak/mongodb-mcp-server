import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { OperationType, ToolArgs } from "../../tool.js";
import { MongoDBToolBase } from "../mongodbTool.js";
import { CONNECTION_NAME_PATTERN } from "../../../common/config/userConfig.js";

export class RemoveConnectionTool extends MongoDBToolBase {
    static toolName = "remove-connection";
    static operationType: OperationType = "connect";
    public description = "Close and remove a named MongoDB connection from the current MCP session.";
    public argsShape = {
        connectionName: z.string().regex(CONNECTION_NAME_PATTERN).describe("Connection to remove"),
    };

    protected override async execute({ connectionName }: ToolArgs<typeof this.argsShape>): Promise<CallToolResult> {
        if (
            !this.session.connectionManager.listConnections().some((connection) => connection.name === connectionName)
        ) {
            throw new Error(
                `Connection '${connectionName}' was not found. Use list-connections to see available names.`
            );
        }
        await this.session.removeConnection(connectionName);
        return { content: [{ type: "text", text: `Removed MongoDB connection '${connectionName}'.` }] };
    }
}
