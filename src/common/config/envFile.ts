import fs from "fs";
import path from "path";

export const ENV_FILE_VARIABLE = "MDB_MCP_ENV_FILE";

const DISABLED_VALUES = new Set(["", "none", "false"]);

const PACKAGE_NAME = "mongodb-mcp-server";

/**
 * Loads server-side configuration from a `.env` file into `process.env`
 * before the user config is parsed, so that secrets such as connection
 * strings can live next to the server instead of in the MCP client config.
 *
 * Resolution:
 * - `MDB_MCP_ENV_FILE` set to a path: that file is loaded; a missing file is an error.
 * - `MDB_MCP_ENV_FILE` set to `none`, `false` or an empty string: loading is disabled.
 * - otherwise: `<package root>/.env` (found from the running script) is loaded if it exists.
 *
 * Variables that are already set (e.g. by the MCP client) are never overridden.
 * `MDB_MCP_ENV_FILE` is removed from the environment afterwards so it doesn't
 * end up in the parsed user config.
 */
export function loadServerEnvFile({
    env = process.env,
    scriptPath = process.argv[1],
    loadEnvFile = (filePath: string): void => process.loadEnvFile(filePath),
}: {
    env?: NodeJS.ProcessEnv;
    scriptPath?: string;
    loadEnvFile?: (filePath: string) => void;
} = {}): { loadedPath?: string; error?: string } {
    const explicitPath = env[ENV_FILE_VARIABLE];
    delete env[ENV_FILE_VARIABLE];

    if (explicitPath !== undefined) {
        if (DISABLED_VALUES.has(explicitPath.trim().toLowerCase())) {
            return {};
        }

        const resolvedPath = path.resolve(explicitPath);
        if (!fs.existsSync(resolvedPath)) {
            return { error: `Error: The env file '${resolvedPath}' set via ${ENV_FILE_VARIABLE} does not exist.` };
        }
        return load(resolvedPath, loadEnvFile);
    }

    const defaultPath = getDefaultEnvFilePath(scriptPath);
    if (!defaultPath || !fs.existsSync(defaultPath)) {
        return {};
    }
    return load(defaultPath, loadEnvFile);
}

/**
 * The default `.env` lives in the package root: the nearest ancestor of the
 * (symlink-resolved) running script whose package.json is this package. The
 * CLI may be started as `dist/index.js` or `dist/{esm,cjs}/index.js`, and the
 * dist folders contain their own package.json files, so match on the name.
 */
function getDefaultEnvFilePath(scriptPath: string | undefined): string | undefined {
    if (!scriptPath) {
        return undefined;
    }

    let directory: string;
    try {
        directory = path.dirname(fs.realpathSync(scriptPath));
    } catch {
        return undefined;
    }

    for (;;) {
        if (isPackageRoot(directory)) {
            return path.join(directory, ".env");
        }
        const parent = path.dirname(directory);
        if (parent === directory) {
            return undefined;
        }
        directory = parent;
    }
}

function isPackageRoot(directory: string): boolean {
    try {
        const packageJson = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8")) as {
            name?: unknown;
        };
        return packageJson.name === PACKAGE_NAME;
    } catch {
        return false;
    }
}

function load(filePath: string, loadEnvFile: (filePath: string) => void): { loadedPath?: string; error?: string } {
    try {
        loadEnvFile(filePath);
        return { loadedPath: filePath };
    } catch (error: unknown) {
        return {
            error: `Error: Failed to load env file '${filePath}': ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}
