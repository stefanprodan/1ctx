import { SandboxClient } from "@ai-openshell/sdk";
import { SandboxSchema } from "@ai-openshell/sdk/raw";
import { createGrpcTransport } from "@connectrpc/connect-node";
export const c = [SandboxClient, SandboxSchema, createGrpcTransport];
