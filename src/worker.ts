import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import type {
  PluginContext,
  BeforeAdapterExecuteParams,
  BeforeAdapterExecuteResult,
  PluginHealthDiagnostics,
} from "@paperclipai/plugin-sdk";
import { handleBeforeAdapterExecute, type PluginConfig } from "./hook-logic.js";
import { resolveAdapterProviderMapping } from "./provider-map.js";
import { pingDpo } from "./dpo-ping.js";
import type { DefaultMode } from "./mode-resolver.js";

const PLUGIN_NAME = "pii-proxy";

interface InstanceConfig {
  dpoUrl: string;
  sharedKey?: string;
  defaultMode?: DefaultMode;
  providers?: string[];
  healthCheckTimeoutMs?: number;
  failClosedOnUnreachable?: boolean;
}

function normalizeConfig(raw: unknown): PluginConfig {
  const cfg = (raw ?? {}) as InstanceConfig;
  return {
    dpoUrl: cfg.dpoUrl ?? "http://localhost:4711",
    sharedKey: cfg.sharedKey,
    defaultMode: (cfg.defaultMode ?? "default-off") as DefaultMode,
    providers: Array.isArray(cfg.providers) && cfg.providers.length > 0
      ? cfg.providers
      : ["anthropic", "openai"],
    healthCheckTimeoutMs:
      typeof cfg.healthCheckTimeoutMs === "number" && cfg.healthCheckTimeoutMs > 0
        ? cfg.healthCheckTimeoutMs
        : 2000,
    failClosedOnUnreachable: cfg.failClosedOnUnreachable === true,
  };
}

let ctx: PluginContext | null = null;
let currentConfig: PluginConfig = normalizeConfig({});
// Upstream-Paperclip (ab ~v2026.11) speichert Plugin-Konfiguration je Company:
// ctx.config.get() ohne companyId wird in setup() abgewiesen, die Konfiguration
// kommt erst über onConfigChanged(config, { companyId }). Bis dahin ist
// `configured` false — und Cloud-Läufe werden blockiert statt ungeschützt
// durchgelassen (der Default `default-off` würde sonst fail-open bedeuten).
let configured = false;

const plugin = definePlugin({
  async setup(hostContext: PluginContext) {
    ctx = hostContext;
    configured = false;
    currentConfig = normalizeConfig({});
    try {
      const raw = await ctx.config.get();
      currentConfig = normalizeConfig(raw);
      configured = true;
    } catch (err) {
      ctx.logger.info(`${PLUGIN_NAME}: config not readable in setup — waiting for onConfigChanged`, {
        reason: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    ctx.logger.info(`${PLUGIN_NAME} plugin started`, {
      dpoUrl: currentConfig.dpoUrl,
      defaultMode: currentConfig.defaultMode,
      providers: currentConfig.providers,
    });
  },

  async onConfigChanged(newConfig: Record<string, unknown>) {
    currentConfig = normalizeConfig(newConfig);
    configured = true;
    if (ctx) {
      ctx.logger.info(`${PLUGIN_NAME} config reloaded`, {
        dpoUrl: currentConfig.dpoUrl,
        defaultMode: currentConfig.defaultMode,
        providers: currentConfig.providers,
      });
    }
  },

  async onHealth(): Promise<PluginHealthDiagnostics> {
    const result = await pingDpo({
      dpoUrl: currentConfig.dpoUrl,
      sharedKey: currentConfig.sharedKey,
      timeoutMs: currentConfig.healthCheckTimeoutMs,
    });
    if (result.reachable) {
      return { status: "ok", message: `pii-proxy reachable at ${currentConfig.dpoUrl}` };
    }
    return {
      status: "degraded",
      message: `pii-proxy unreachable at ${currentConfig.dpoUrl} (${result.reason}). Cloud-LLM agent runs under 'required' mode will be blocked.`,
    };
  },

  async onBeforeAdapterExecute(
    input: BeforeAdapterExecuteParams,
  ): Promise<BeforeAdapterExecuteResult | void> {
    if (!configured && ctx) {
      // Nach einem blossen Worker-Neustart liefert der Upstream-Host die
      // Konfiguration nicht erneut; mit der Company des Laufs nachholen.
      try {
        const get = ctx.config.get as unknown as (companyId?: string) => Promise<unknown>;
        currentConfig = normalizeConfig(await get.call(ctx.config, input.companyId));
        configured = true;
        ctx.logger.info(`${PLUGIN_NAME}: config loaded lazily`, { companyId: input.companyId });
      } catch (err) {
        ctx.logger.warn(`${PLUGIN_NAME}: lazy config load failed`, {
          companyId: input.companyId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (!configured) {
      // Ohne Konfiguration kennen wir weder DPO-Adresse noch Schlüssel. Für
      // Cloud-Adapter heißt das: blockieren. Lokale Adapter betrifft das nicht.
      if (!resolveAdapterProviderMapping(input.adapterType, ["anthropic", "openai"])) return;
      ctx?.logger.error(`${PLUGIN_NAME}: no configuration yet — blocking cloud run`, {
        agentId: input.agentId,
        runId: input.runId,
        adapterType: input.adapterType,
      });
      return {
        block: {
          reason: "pii_proxy_not_configured",
          message: "pii-proxy has not received its configuration yet — cloud run blocked",
        },
      };
    }
    const result = await handleBeforeAdapterExecute(input, currentConfig, {
      log: (level, message, fields) => {
        if (!ctx) return;
        const fn =
          level === "error"
            ? ctx.logger.error
            : level === "warn"
              ? ctx.logger.warn
              : ctx.logger.info;
        fn.call(ctx.logger, message, fields);
      },
    });
    if (result.block) return { block: result.block };
    if (result.env || result.runtimeConfig) return result;
    return; // no changes
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
