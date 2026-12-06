import fs from "node:fs/promises";
import path from "node:path";
import envPaths, { type Paths } from "env-paths";
import type Serverless from "serverless";
import type Aws from "serverless/aws.js";
import type Plugin from "serverless/classes/Plugin.js";
import { fileHash } from "./hash.js";
import { SpawnResult } from "./spawn.js";
import type { Architecture, ServerlessWithUv, ServiceWithUv } from "./types.js";
import { generateLayer, generateRequirements } from "./uv.js";
import { zipAddDirectory, zipDirectory } from "./zip.js";

async function fileExists(file: string): Promise<boolean> {
    try {
        await fs.stat(file);
        return true;
    } catch (_e) {
        return false;
    }
}

class UVPlugin implements Plugin {
    serverless: ServerlessWithUv;
    hooks: Plugin.Hooks;
    log: Plugin.Logging["log"];
    aws: Aws;
    envPaths: Paths;

    constructor(
        serverless: Serverless,
        _options: Serverless.Options,
        { log }: Plugin.Logging,
    ) {
        this.serverless = serverless as ServerlessWithUv;
        this.aws = serverless.getProvider("aws");
        this.log = log;
        this.envPaths = envPaths("serverless-uv", { suffix: "" });
        this.registerProperties();
        this.hooks = {
            "before:package:createDeploymentArtifacts": () =>
                this.compileRequirements(),
            "after:package:createDeploymentArtifacts": () =>
                this.addRequirements(),
        };
    }

    registerProperties() {
        this.serverless.configSchemaHandler.defineCustomProperties({
            properties: {
                uv: {
                    type: "object",
                    properties: {
                        enabled: { type: "boolean" },
                        layer: { type: "boolean" },
                        cacheEnabled: { type: "boolean" },
                        cacheDir: { type: "string" },
                    },
                },
            },
        });
        this.serverless.configSchemaHandler.defineFunctionProperties("aws", {
            properties: {
                uv: {
                    type: "object",
                    properties: {
                        enabled: { type: "boolean" },
                        layer: { type: "boolean" },
                    },
                },
            },
        });
        if (
            this.serverless.configSchemaHandler.schema.properties
                .webFunctions != null
        ) {
            for (const subSchema of Object.values(
                this.serverless.configSchemaHandler.schema.properties
                    .webFunctions.patternProperties,
            )) {
                subSchema.properties.uv = {
                    type: "object",
                    properties: {
                        enabled: { type: "boolean" },
                    },
                };
            }
        }
    }

    get serviceName(): string {
        return this.serverless.service.service ?? "";
    }

    get stage(): string {
        return this.aws.getStage();
    }

    get uvBinaryPath(): string {
        return "uv";
    }

    get serviceDirectory(): string {
        return this.serverless.serviceDir;
    }

    get requirementsPath(): string {
        return path.join(
            this.serviceDirectory,
            ".serverless",
            "requirements.txt",
        );
    }

    async compileRequirements() {
        try {
            await generateRequirements(
                this.serviceDirectory,
                this.uvBinaryPath,
                this.requirementsPath,
            );
        } catch (e: unknown) {
            if (
                typeof e === "object" &&
                e != null &&
                e instanceof SpawnResult
            ) {
                this.log.error(e.std.toString());
                throw new Error(
                    `Failed to compile requirements.txt, error code: ${e.code}`,
                );
            } else {
                throw new Error(`Failed to compile requirements.txt: ${e}`);
            }
        }
    }

    #getLayerName(runtime: string, architecture: string): string {
        return `uv${runtime.replace(".", "")}${architecture.replace("x86_", "amd")}`;
    }

    #getLayerResourceName(runtime: string, architecture: string): string {
        return this.aws.naming.getLambdaLayerLogicalId(
            this.#getLayerName(runtime, architecture),
        );
    }

    get cacheDir(): string | null {
        const customCacheDir =
            this.serverless.service.custom?.uv?.cacheDir ??
            process.env.SERVERLESS_UV_CACHE_DIR ??
            this.envPaths.cache;
        const cacheEnabled =
            this.serverless.service.custom?.uv?.cacheEnabled ??
            process.env.SERVERLESS_UV_CACHE_ENABLED !== "false";
        return cacheEnabled && customCacheDir !== "" ? customCacheDir : null;
    }

    async buildLayer(
        runtime: string,
        architecture: Architecture,
        requirementsHash: string,
        layer: boolean,
    ): Promise<string> {
        const layerName = this.#getLayerName(runtime, architecture);
        const layerArtifactName =
            this.aws.naming.getLayerArtifactName(layerName);
        const layerArtifactPath = path.join(
            this.serviceDirectory,
            ".serverless",
            layerArtifactName,
        );
        const layerSourcePath = layerArtifactPath.replace(/\.zip$/, "");

        const baseName = `${requirementsHash}_${architecture}_${runtime}`;
        const cacheDir = this.cacheDir;
        const buildSourcePath =
            cacheDir != null ? path.join(cacheDir, baseName) : layerSourcePath;
        const buildArtifactPath =
            cacheDir != null
                ? path.join(cacheDir, `${baseName}.zip`)
                : layerArtifactPath;

        const completionFile = path.join(
            buildSourcePath,
            ".completed_requirements",
        );

        if (!(await fileExists(completionFile))) {
            await fs.rm(buildSourcePath, { recursive: true, force: true });
            await fs.mkdir(buildSourcePath, { recursive: true });
            try {
                await generateLayer(
                    this.serviceDirectory,
                    this.uvBinaryPath,
                    runtime,
                    architecture,
                    buildSourcePath,
                    this.requirementsPath,
                );
            } catch (e) {
                if (e instanceof SpawnResult) {
                    this.log.error(e.std.toString());
                    throw new Error(
                        `Failed to build requirements for ${runtime} @ ${architecture}: exited with code ${e.code}`,
                    );
                }
                throw e;
            }
            await fs.writeFile(completionFile, "");
        }

        if (!(await fileExists(buildArtifactPath))) {
            try {
                await zipDirectory(buildSourcePath, buildArtifactPath);
            } catch (e) {
                await Promise.allSettled([
                    fs.rm(buildArtifactPath, { force: true }),
                ]);
                throw e;
            }
        }

        // rm removes a stale link from an earlier build, not its target.
        if (buildSourcePath !== layerSourcePath) {
            await fs.rm(layerSourcePath, { recursive: true, force: true });
            await fs.symlink(buildSourcePath, layerSourcePath);
        }

        if (layer) {
            if (buildArtifactPath !== layerArtifactPath) {
                await fs.rm(layerArtifactPath, { force: true });
                await fs.symlink(buildArtifactPath, layerArtifactPath);
            }
            const layerNameSuffix = `${runtime.replace(".", "")}-${architecture.replace("x86_", "amd")}-uv`;

            this.serverless.service.layers ??= {};
            this.serverless.service.layers[layerName] = {
                architecture,
                artifact: path.join(".serverless", layerArtifactName),
                compatibleRuntimes: [runtime],
                description: "Python requirements generated by serverless-uv",
                name: `${this.serviceName}-${this.stage}-${layerNameSuffix}`,
            };
        }

        return buildSourcePath;
    }

    async addRequirements() {
        const defaultEnabled = (this.serverless.service as ServiceWithUv).custom
            ?.uv?.enabled;
        const useLayers = this.serverless.service.custom?.uv?.layer ?? true;
        const targets = new Map<string, [string, Architecture]>();
        const layers = new Map<string, [string, Architecture]>();
        const layerArtifacts = new Set<string>();
        const nonLayers = new Map<string, [string, Architecture]>(); // Maps artifact name to runtime+architecture
        const artifactsWithRequirements = new Map<string, Set<string>>();
        const defaultRuntime = this.serverless.service.provider?.runtime;
        const defaultArchitecture: Architecture | undefined = (
            this.serverless.service as ServiceWithUv
        ).provider.architecture as Architecture | undefined;

        const functionNames = this.serverless.service.getAllFunctions();
        for (const functionName of functionNames) {
            const func = this.serverless.service.getFunction(functionName);
            if ((func.uv?.enabled ?? defaultEnabled) === false) {
                continue;
            }
            const runtime = func.runtime ?? defaultRuntime;
            const architecture = (func.architecture ??
                defaultArchitecture ??
                "x86_64") as Architecture;
            if (runtime?.startsWith("python")) {
                const targetKey = `${runtime}:${architecture}`;
                targets.set(targetKey, [runtime, architecture]);
                const artifactName =
                    this.serverless.service.package?.individually ||
                    func.package?.individually
                        ? this.aws.naming.getFunctionArtifactName(functionName)
                        : this.aws.naming.getServiceArtifactName();

                if (func.uv?.layer ?? useLayers) {
                    if (nonLayers.has(artifactName)) {
                        throw new Error(
                            `Cannot build layer and non-layer for ${artifactName}`,
                        );
                    }
                    layerArtifacts.add(artifactName);
                    layers.set(targetKey, [runtime, architecture]);
                    const layerResource = this.#getLayerResourceName(
                        runtime,
                        architecture,
                    );
                    func.layers = [
                        { Ref: layerResource },
                        ...(func.layers ?? []),
                    ];
                } else {
                    if (layerArtifacts.has(artifactName)) {
                        throw new Error(
                            `Cannot build layer and non-layer for ${artifactName}`,
                        );
                    }
                    const config = nonLayers.get(artifactName);
                    if (config != null) {
                        if (
                            config[0] !== runtime ||
                            config[1] !== architecture
                        ) {
                            throw new Error(
                                `Incompatible runtimes for function artifact ${artifactName}: ${config[0]}@${config[1]} and ${runtime}@${architecture}`,
                            );
                        }
                    } else {
                        nonLayers.set(artifactName, [runtime, architecture]);
                        const files =
                            artifactsWithRequirements.get(targetKey) ??
                            new Set<string>();
                        files.add(artifactName);
                        artifactsWithRequirements.set(targetKey, files);
                    }
                }
            }
        }

        if (this.serverless.service.getAllWebFunctions != null) {
            const webFunctionNames =
                this.serverless.service.getAllWebFunctions();
            for (const functionName of webFunctionNames) {
                const func =
                    this.serverless.service.getWebFunction(functionName);
                if (
                    func == null ||
                    !(func.uv?.enabled ?? defaultEnabled) ||
                    !func.runtime?.startsWith("python")
                ) {
                    continue;
                }
                const runtime = func.runtime ?? defaultRuntime;
                const architecture = "arm64";
                const targetKey = `${runtime}:${architecture}`;
                targets.set(targetKey, [runtime, architecture]);
                const artifactName =
                    this.aws.naming.getWebFunctionArtifactName(functionName);
                const files =
                    artifactsWithRequirements.get(targetKey) ??
                    new Set<string>();
                files.add(artifactName);
                artifactsWithRequirements.set(targetKey, files);
            }
        }

        if (targets.size === 0) {
            return;
        }

        const requirementsHash = await fileHash(
            "sha256",
            this.requirementsPath,
        );

        if (requirementsHash == null) {
            throw new Error("Failed to hash requirements");
        }

        for (const [runtime, architecture] of targets.values()) {
            const targetKey = `${runtime}:${architecture}`;
            const directory = await this.buildLayer(
                runtime,
                architecture,
                requirementsHash,
                layers.has(targetKey),
            );

            if (artifactsWithRequirements.has(targetKey)) {
                for (const artifactName of artifactsWithRequirements.get(
                    targetKey,
                ) ?? []) {
                    await zipAddDirectory(
                        path.join(directory, "python"),
                        path.join(
                            this.serviceDirectory,
                            ".serverless",
                            artifactName,
                        ),
                    );
                }
            }
        }
    }
}

export default UVPlugin;
