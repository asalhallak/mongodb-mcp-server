import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { MongoDBToolBase } from "../mongodbTool.js";
import type { ToolArgs, OperationType } from "../../tool.js";
import type { Server } from "../../../server.js";
import { CONNECTION_NAME_PATTERN } from "../../../common/config/userConfig.js";
import { LogId } from "../../../common/logging/index.js";
export class ConnectTool extends MongoDBToolBase {
    static toolName = "connect";
    public override description =
        "Connect to a MongoDB instance and make it active. Provide a connectionName to keep it as a named connection; otherwise the legacy default connection is used.";

    // Here the default is empty just to trigger registration, but we're going to override it with the correct
    // schema in the register method.
    public override argsShape = {
        connectionString: z.string().describe("MongoDB connection string (in the mongodb:// or mongodb+srv:// format)"),
        connectionName: z
            .string()
            .regex(CONNECTION_NAME_PATTERN)
            .optional()
            .describe("Optional name used to retain and later select this connection"),
    };

    static operationType: OperationType = "connect";

    public override register(server: Server): boolean {
        return super.register(server);
    }

    protected override verifyAllowed(): boolean {
        if (!this.config.allowRuntimeConnectionStrings) {
            this.session.logger.debug({
                id: LogId.toolDisabled,
                context: "tool",
                message: `Prevented registration of ${this.name} because runtime connection strings are disabled in the config`,
                noRedaction: true,
            });
            return false;
        }

        return super.verifyAllowed();
    }

    protected override async execute({
        connectionString,
        connectionName,
    }: ToolArgs<typeof this.argsShape>): Promise<CallToolResult> {
        await this.session.connectToMongoDB({ connectionString, connectionName });

        return {
            content: [
                {
                    type: "text",
                    text: `Successfully connected to MongoDB using connection '${connectionName ?? "default"}'.`,
                },
            ],
        };
    }
}
