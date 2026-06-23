import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { OperationType } from "../../tool.js";
import { MongoDBToolBase } from "../mongodbTool.js";

export class ListConnectionsTool extends MongoDBToolBase {
    static toolName = "list-connections";
    static operationType: OperationType = "connect";
    public description = "List named MongoDB connections and their status without exposing connection strings.";
    public argsShape = {};

    protected override execute(): Promise<CallToolResult> {
        const connections = this.session.connectionManager.listConnections().map((connection) => ({
            name: connection.name,
            status: connection.status,
            isActive: connection.isActive,
            source: connection.source,
            authType: connection.connectionStringInfo?.authType,
            hostType: connection.connectionStringInfo?.hostType,
            atlasClusterName: connection.connectedAtlasCluster?.clusterName,
        }));
        return Promise.resolve({ content: [{ type: "text", text: JSON.stringify({ connections }) }] });
    }
}
