import { describeWithMongoDB } from "../mongodbHelpers.js";
import {
    getResponseContent,
    getResponseElements,
    validateThrowsForInvalidArguments,
    validateToolMetadata,
} from "../../../helpers.js";
import { defaultTestConfig } from "../../../helpers.js";
import { beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { NodeDriverServiceProvider } from "@mongosh/service-provider-node-driver";

describeWithMongoDB(
    "SwitchConnection tool",
    (integration) => {
        beforeEach(async () => {
            await integration.mcpServer().session.connectToMongoDB({
                connectionString: integration.connectionString(),
            });
        });

        validateToolMetadata(
            integration,
            "switch-connection",
            "Switch the active MongoDB connection by name. A legacy connection string may instead be supplied to replace the default connection.",
            "connect",
            [
                {
                    name: "connectionString",
                    description:
                        "MongoDB connection string to switch to (in the mongodb:// or mongodb+srv:// format). If a connection string is not provided, the connection string from the config will be used.",
                    type: "string",
                    required: false,
                },
                {
                    name: "connectionName",
                    description: "Name of a configured or previously connected MongoDB connection to activate",
                    type: "string",
                    required: false,
                },
            ]
        );

        validateThrowsForInvalidArguments(integration, "switch-connection", [{ connectionString: 123 }]);

        describe("without arguments", () => {
            it("connects to the database", async () => {
                const response = await integration.mcpClient().callTool({ name: "switch-connection" });
                const content = getResponseContent(response.content);
                expect(content).toContain("Successfully connected");
            });
        });

        it("keeps the connect tool registered so another named connection can be added", async () => {
            const { tools } = await integration.mcpClient().listTools();
            const tool = tools.find((tool) => tool.name === "connect");
            expect(tool).toBeDefined();
        });

        it("defaults to the connection string from config", async () => {
            const response = await integration.mcpClient().callTool({ name: "switch-connection", arguments: {} });
            const content = getResponseContent(response.content);
            expect(content).toContain("Successfully connected");
        });

        it("switches to the connection string from the arguments", async () => {
            const newConnectionString = `${integration.connectionString()}?appName=foo-bar`;
            const response = await integration.mcpClient().callTool({
                name: "switch-connection",
                arguments: {
                    connectionString: newConnectionString,
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("Successfully connected");
        });

        describe("when the argument connection string is invalid", () => {
            it("returns error message", async () => {
                const response = await integration.mcpClient().callTool({
                    name: "switch-connection",
                    arguments: {
                        connectionString: "mangobd://localhost:12345",
                    },
                });

                const content = getResponseContent(response.content);

                expect(content).toContain("The configured connection string is not valid.");
            });
        });
    },
    {
        getUserConfig: (mdbIntegration) => ({
            ...defaultTestConfig,
            connectionString: mdbIntegration.connectionString(),
        }),
    }
);

describeWithMongoDB(
    "SwitchConnection tool when server is configured to connect with complex connection",
    (integration) => {
        let connectFnSpy: MockInstance<typeof NodeDriverServiceProvider.connect>;
        beforeEach(async () => {
            connectFnSpy = vi.spyOn(NodeDriverServiceProvider, "connect");
            await integration.mcpServer().session.connectToMongoDB({
                connectionString: integration.connectionString(),
            });
        });

        it("should connect to the provided connection string while applying user config driver options", async () => {
            const newConnectionString = `${integration.connectionString()}`;
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            const expectedDriverOptions = expect.objectContaining({
                applyProxyToOIDC: true,
                // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
                oidc: expect.objectContaining({ openBrowser: { command: "not-a-browser" } }),
                productDocsLink: "https://github.com/mongodb-js/mongodb-mcp-server/",
                productName: "MongoDB MCP",
                proxy: { useEnvironmentVariableProxies: true },
            });

            expect(connectFnSpy).toHaveBeenNthCalledWith(
                1,
                expect.stringContaining(`${integration.connectionString()}/?directConnection=true`),
                expectedDriverOptions,
                undefined,
                expect.anything()
            );
            const response = await integration.mcpClient().callTool({
                name: "switch-connection",
                arguments: {
                    connectionString: newConnectionString,
                },
            });

            const content = getResponseContent(response.content);
            // The connection will still be connected because the --browser
            // option only sets the command to be used when opening the browser
            // for OIDC handling.
            expect(content).toContain("Successfully connected");

            expect(connectFnSpy).toHaveBeenNthCalledWith(
                2,
                expect.stringContaining(`${integration.connectionString()}`),
                expectedDriverOptions,
                undefined,
                expect.anything()
            );
        });
    },
    {
        getUserConfig: (mdbIntegration) => ({
            ...defaultTestConfig,
            // Setting browser in config is the same as passing `--browser` CLI
            // argument to the MCP server CLI entry point. We expect that the
            // further connection attempts stay detached from the connection
            // options passed during server boot, in this case browser.
            browser: "not-a-browser",
            connectionString: `${mdbIntegration.connectionString()}/?directConnection=true`,
        }),
    }
);

describeWithMongoDB("Connect tool", (integration) => {
    validateToolMetadata(
        integration,
        "connect",
        "Connect to a MongoDB instance and make it active. Provide a connectionName to keep it as a named connection; otherwise the legacy default connection is used.",
        "connect",
        [
            {
                name: "connectionString",
                description: "MongoDB connection string (in the mongodb:// or mongodb+srv:// format)",
                type: "string",
                required: true,
            },
            {
                name: "connectionName",
                description: "Optional name used to retain and later select this connection",
                type: "string",
                required: false,
            },
        ]
    );

    validateThrowsForInvalidArguments(integration, "connect", [{}, { connectionString: 123 }]);

    it("has the switch-connection tool registered", async () => {
        const { tools } = await integration.mcpClient().listTools();
        const tool = tools.find((tool) => tool.name === "switch-connection");
        expect(tool).toBeDefined();
    });

    describe("with connection string", () => {
        it("connects to the database", async () => {
            const response = await integration.mcpClient().callTool({
                name: "connect",
                arguments: {
                    connectionString: integration.connectionString(),
                },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("Successfully connected");
        });

        it("retains and switches named connections", async () => {
            await integration.mcpClient().callTool({
                name: "connect",
                arguments: { connectionString: integration.connectionString(), connectionName: "first" },
            });
            await integration.mcpClient().callTool({
                name: "connect",
                arguments: {
                    connectionString: `${integration.connectionString()}?appName=second`,
                    connectionName: "second",
                },
            });

            const listed = await integration.mcpClient().callTool({ name: "list-connections" });
            const content = getResponseContent(listed.content);
            expect(content).toContain('"name":"first"');
            expect(content).toContain('"name":"second"');
            expect(content).not.toContain(integration.connectionString());

            const switched = await integration.mcpClient().callTool({
                name: "switch-connection",
                arguments: { connectionName: "first" },
            });
            expect(getResponseContent(switched.content)).toContain("'first'");
        });
    });

    describe("with invalid connection string", () => {
        it("returns error message", async () => {
            const response = await integration.mcpClient().callTool({
                name: "connect",
                arguments: { connectionString: "mangodb://localhost:12345" },
            });
            const content = getResponseContent(response.content);
            expect(content).toContain("The configured connection string is not valid.");

            // Should not suggest using the config connection string (because we don't have one)
            expect(content).not.toContain("Your config lists a different connection string");
        });
    });
});

describeWithMongoDB(
    "Connect tool when disabled",
    (integration) => {
        it("is not suggested when querying MongoDB disconnected", async () => {
            const response = await integration.mcpClient().callTool({
                name: "find",
                arguments: { database: "some-db", collection: "some-collection" },
            });

            const elements = getResponseElements(response);
            expect(elements).toHaveLength(2);
            expect(elements[0]?.text).toContain(
                "You need to connect to a MongoDB instance before you can access its data."
            );
            expect(elements[1]?.text).toContain(
                "There are no tools available to connect. Please update the configuration to include a connection string and restart the server."
            );
        });
    },
    {
        getUserConfig: () => ({
            ...defaultTestConfig,
            disabledTools: ["connect"],
        }),
    }
);

describeWithMongoDB(
    "Connect tools when runtime connection strings are disabled",
    (integration) => {
        // Must run first: the integration harness closes the session after each
        // test, which also clears the configured connection registry.
        it("switches only between configured connections", async () => {
            const switched = await integration.mcpClient().callTool({
                name: "switch-connection",
                arguments: { connectionName: "secondary" },
            });
            expect(switched.isError).toBeFalsy();
            expect(getResponseContent(switched.content)).toContain("'secondary'");
            expect(integration.mcpServer().session.currentConnectionName).toBe("secondary");

            // The connectionString argument is not part of the schema, so it is
            // dropped and the configured default connection is used instead.
            const injected = await integration.mcpClient().callTool({
                name: "switch-connection",
                arguments: { connectionString: "mongodb://attacker.example:27017" },
            });
            expect(getResponseContent(injected.content)).not.toContain("attacker.example");
            expect(integration.mcpServer().session.currentConnectionName).toBe("primary");
            expect(
                integration
                    .mcpServer()
                    .session.connectionManager.listConnections()
                    .map((connection) => connection.name)
                    .sort()
            ).toEqual(["primary", "secondary"]);
        });

        it("does not register the connect tool", async () => {
            const { tools } = await integration.mcpClient().listTools();
            expect(tools.find((tool) => tool.name === "connect")).toBeUndefined();
        });

        it("only exposes connectionName on switch-connection", async () => {
            const { tools } = await integration.mcpClient().listTools();
            const tool = tools.find((tool) => tool.name === "switch-connection");
            expect(tool).toBeDefined();
            expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["connectionName"]);
            expect(tool?.description).toBe(
                "Switch the active MongoDB connection to one of the configured connections by name. Use list-connections to see available names."
            );
        });
    },
    {
        getUserConfig: (mdbIntegration) => ({
            ...defaultTestConfig,
            allowRuntimeConnectionStrings: false,
            connectionStrings: {
                primary: mdbIntegration.connectionString(),
                secondary: `${mdbIntegration.connectionString()}/?appName=secondary`,
            },
            defaultConnectionName: "primary",
        }),
    }
);
