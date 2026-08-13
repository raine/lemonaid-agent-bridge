import { supportedCapabilities } from "./policy.js";
import type {
  NativeHostIdentity,
  RuntimeBridgeConfig,
  StaticBridgeConfig,
} from "./background-types.js";

const businessIdPattern = /^\d{7}-\d$/;
const buildIdPattern = /^[0-9a-f]{64}$/;

export function requiresExtensionReload(
  value: unknown,
  staticConfig: StaticBridgeConfig,
): boolean {
  const buildId = (value as Partial<RuntimeBridgeConfig>)?.extensionBuildId;
  return (
    typeof buildId === "string" &&
    buildIdPattern.test(buildId) &&
    buildId !== staticConfig.extensionBuildId
  );
}

export function validateHostIdentity(
  protocolVersion: unknown,
  hostVersion: unknown,
  staticConfig: StaticBridgeConfig,
): NativeHostIdentity {
  if (protocolVersion !== staticConfig.nativeProtocolVersion) {
    throw new Error(
      `Native host protocol is incompatible with extension protocol ${staticConfig.nativeProtocolVersion}. Reload Lemonaid Agent Bridge in chrome://extensions or restart Chrome.`,
    );
  }
  if (
    typeof hostVersion !== "string" ||
    hostVersion.length < 1 ||
    hostVersion.length > 64
  ) {
    throw new Error("The native host supplied an invalid build version.");
  }
  return { protocolVersion, hostVersion };
}

export function validateRuntimeConfig(value: unknown): RuntimeBridgeConfig {
  const config = value as Partial<RuntimeBridgeConfig>;
  if (
    !businessIdPattern.test(config.businessId || "") ||
    !buildIdPattern.test(config.extensionBuildId || "") ||
    !Array.isArray(config.capabilities) ||
    config.capabilities.length < 1 ||
    config.capabilities.some(
      (capability) => !supportedCapabilities.has(capability),
    ) ||
    new Set(config.capabilities).size !== config.capabilities.length ||
    !Number.isSafeInteger(config.maxFileBytes) ||
    Number(config.maxFileBytes) < 1 ||
    Number(config.maxFileBytes) > 25 * 1024 * 1024 ||
    !Number.isSafeInteger(config.maxDownloadBytes) ||
    Number(config.maxDownloadBytes) < 1 ||
    Number(config.maxDownloadBytes) > 1024 * 1024 * 1024
  ) {
    throw new Error(
      "The native host supplied an invalid Lemonaid company boundary.",
    );
  }
  return config as RuntimeBridgeConfig;
}

export class BridgeSession {
  private runtimeConfig: RuntimeBridgeConfig | null = null;
  private hostIdentity: NativeHostIdentity | null = null;

  constructor(private readonly staticConfig: StaticBridgeConfig) {}

  configure(
    value: unknown,
    protocolVersion: unknown,
    hostVersion: unknown,
  ): RuntimeBridgeConfig {
    this.hostIdentity = validateHostIdentity(
      protocolVersion,
      hostVersion,
      this.staticConfig,
    );
    this.runtimeConfig = validateRuntimeConfig(value);
    return this.runtimeConfig;
  }

  clear(): void {
    this.runtimeConfig = null;
    this.hostIdentity = null;
  }

  get identity(): NativeHostIdentity {
    if (!this.hostIdentity)
      throw new Error("The local bridge has no native host identity.");
    return this.hostIdentity;
  }

  get extensionVersion(): string {
    return this.staticConfig.extensionVersion;
  }

  get optionalConfig(): RuntimeBridgeConfig | null {
    return this.runtimeConfig;
  }

  get config(): RuntimeBridgeConfig {
    if (!this.runtimeConfig)
      throw new Error("The local bridge has no configured Lemonaid company.");
    return this.runtimeConfig;
  }

  requireCapabilities(...capabilities: string[]): void {
    if (
      !this.runtimeConfig ||
      capabilities.some(
        (capability) => !this.runtimeConfig?.capabilities.includes(capability),
      )
    ) {
      throw new Error(
        `Action requires capabilities: ${capabilities.join(", ")}.`,
      );
    }
  }
}
