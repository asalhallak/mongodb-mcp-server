import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadServerEnvFile } from "../../../../src/common/config/envFile.js";
import { parseUserConfig } from "../../../../src/common/config/parseUserConfig.js";

describe("loadServerEnvFile", () => {
    let tmpDir: string;
    let packageRoot: string;
    let scriptPath: string;

    beforeEach(() => {
        tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mdb-mcp-env-")));
        packageRoot = path.join(tmpDir, "pkg");
        // Mirror the published layout: <root>/dist/esm/index.js with a nested package.json.
        fs.mkdirSync(path.join(packageRoot, "dist", "esm"), { recursive: true });
        fs.writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ name: "mongodb-mcp-server" }));
        fs.writeFileSync(path.join(packageRoot, "dist", "esm", "package.json"), JSON.stringify({ type: "module" }));
        scriptPath = path.join(packageRoot, "dist", "esm", "index.js");
        fs.writeFileSync(scriptPath, "");
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("loads .env from the package root by default", () => {
        fs.writeFileSync(path.join(packageRoot, ".env"), "MDB_MCP_READ_ONLY=true\n");
        const env: NodeJS.ProcessEnv = {};

        const result = loadServerEnvFile({ env, scriptPath, loadEnvFile: (file) => loadInto(env, file) });

        expect(result).toEqual({ loadedPath: path.join(packageRoot, ".env") });
        expect(env.MDB_MCP_READ_ONLY).toBe("true");
    });

    it("finds the package root when started from dist/index.js", () => {
        fs.writeFileSync(path.join(packageRoot, ".env"), "MDB_MCP_READ_ONLY=true\n");
        const shimPath = path.join(packageRoot, "dist", "index.js");
        fs.writeFileSync(shimPath, "");
        const env: NodeJS.ProcessEnv = {};

        const result = loadServerEnvFile({ env, scriptPath: shimPath, loadEnvFile: (file) => loadInto(env, file) });

        expect(result.loadedPath).toBe(path.join(packageRoot, ".env"));
    });

    it("silently skips a missing default .env", () => {
        const env: NodeJS.ProcessEnv = {};
        expect(loadServerEnvFile({ env, scriptPath, loadEnvFile: failIfCalled })).toEqual({});
    });

    it("skips loading when the package root cannot be found", () => {
        const strayScript = path.join(tmpDir, "index.js");
        fs.writeFileSync(strayScript, "");
        expect(loadServerEnvFile({ env: {}, scriptPath: strayScript, loadEnvFile: failIfCalled })).toEqual({});
    });

    it("loads the file set in MDB_MCP_ENV_FILE and removes the variable", () => {
        const customPath = path.join(tmpDir, "custom.env");
        fs.writeFileSync(customPath, "MDB_MCP_READ_ONLY=true\n");
        const env: NodeJS.ProcessEnv = { MDB_MCP_ENV_FILE: customPath };

        const result = loadServerEnvFile({ env, scriptPath, loadEnvFile: (file) => loadInto(env, file) });

        expect(result).toEqual({ loadedPath: customPath });
        expect(env.MDB_MCP_READ_ONLY).toBe("true");
        expect(env).not.toHaveProperty("MDB_MCP_ENV_FILE");
    });

    it("errors when MDB_MCP_ENV_FILE points to a missing file", () => {
        const env: NodeJS.ProcessEnv = { MDB_MCP_ENV_FILE: path.join(tmpDir, "missing.env") };
        expect(loadServerEnvFile({ env, scriptPath, loadEnvFile: failIfCalled }).error).toContain("does not exist");
    });

    for (const disabled of ["none", "false", ""]) {
        it(`disables loading when MDB_MCP_ENV_FILE is '${disabled}'`, () => {
            fs.writeFileSync(path.join(packageRoot, ".env"), "MDB_MCP_READ_ONLY=true\n");
            const env: NodeJS.ProcessEnv = { MDB_MCP_ENV_FILE: disabled };

            expect(loadServerEnvFile({ env, scriptPath, loadEnvFile: failIfCalled })).toEqual({});
            expect(env).not.toHaveProperty("MDB_MCP_ENV_FILE");
        });
    }

    it("returns an error when the file cannot be parsed", () => {
        fs.writeFileSync(path.join(packageRoot, ".env"), "");
        const result = loadServerEnvFile({
            env: {},
            scriptPath,
            loadEnvFile: () => {
                throw new Error("boom");
            },
        });
        expect(result.error).toContain("boom");
    });

    describe("with process.loadEnvFile", () => {
        const keys = [
            "MDB_MCP_CONNECTION_STRINGS",
            "MDB_MCP_DEFAULT_CONNECTION_NAME",
            "MDB_MCP_ALLOW_RUNTIME_CONNECTION_STRINGS",
            "MDB_MCP_READ_ONLY",
        ];
        let previous: Record<string, string | undefined>;

        beforeEach(() => {
            previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
            for (const key of keys) {
                delete process.env[key];
            }
        });

        afterEach(() => {
            for (const key of keys) {
                if (previous[key] === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = previous[key];
                }
            }
        });

        it("round-trips single-quoted JSON into the parsed config without overriding existing variables", () => {
            fs.writeFileSync(
                path.join(packageRoot, ".env"),
                [
                    `MDB_MCP_CONNECTION_STRINGS='{"local":"mongodb://localhost:27017","prod":"mongodb+srv://u:p@host/?a=b&c=d"}'`,
                    "MDB_MCP_DEFAULT_CONNECTION_NAME=local",
                    "MDB_MCP_ALLOW_RUNTIME_CONNECTION_STRINGS=false",
                    "MDB_MCP_READ_ONLY=false",
                ].join("\n")
            );
            // Set by the MCP client: must win over the .env file.
            process.env.MDB_MCP_READ_ONLY = "true";

            expect(loadServerEnvFile({ env: process.env, scriptPath }).error).toBeUndefined();
            const { parsed, error } = parseUserConfig({ args: [] });

            expect(error).toBeUndefined();
            expect(parsed?.connectionStrings).toEqual({
                local: "mongodb://localhost:27017",
                prod: "mongodb+srv://u:p@host/?a=b&c=d",
            });
            expect(parsed?.defaultConnectionName).toBe("local");
            expect(parsed?.allowRuntimeConnectionStrings).toBe(false);
            expect(parsed?.readOnly).toBe(true);
        });
    });
});

function failIfCalled(): never {
    throw new Error("loadEnvFile should not be called");
}

/** Minimal loader for tests that must not touch process.env. */
function loadInto(env: NodeJS.ProcessEnv, file: string): void {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (match?.[1] && env[match[1]] === undefined) {
            env[match[1]] = match[2];
        }
    }
}
