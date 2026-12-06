import type Serverless from "serverless";
import type Service from "serverless/classes/Service.js";

export const ARCHITECTURES = ["arm64", "x86_64"] as const;
export type Architecture = (typeof ARCHITECTURES)[number];

declare module "serverless" {
    interface FunctionDefinition {
        architecture?: Architecture;
        layers?: Array<string | { Ref: string }>;

        uv?: {
            enabled?: boolean;
            layer?: boolean;
        };
    }
}

export type PluginConfig = {
    enabled?: boolean;
    cacheDir?: string;
    cacheEnabled?: boolean;
    layer?: boolean;
};

export type ServiceArchitecture = {
    provider: Service["provider"] & {
        architecture?: Architecture;
    };
};

type WebFunctionDefinition = {
    runtime?: string;
    entryPoint?: string;

    uv?: {
        enabled?: boolean;
    };
};

export type ServiceWebFunctions = {
    webFunctions?: Record<string, WebFunctionDefinition>;

    getAllWebFunctions(): string[];
    getWebFunction(name: string): WebFunctionDefinition | undefined;
};

export type ServiceWithUv = Service & {
    custom: Service["custom"] & { uv: PluginConfig };
} & ServiceArchitecture &
    ServiceWebFunctions;

export type ServerlessWithUv = Serverless & {
    service?: ServiceWithUv;

    configSchemaHandler: Serverless["configSchemaHandler"] & {
        schema: {
            properties: {
                webFunctions?: {
                    patternProperties: Record<
                        string,
                        {
                            properties: Record<string, unknown>;
                        }
                    >;
                };
            };
        };
    };
};
