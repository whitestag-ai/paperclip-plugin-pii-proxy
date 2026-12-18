import { describe, it, expect, vi, afterEach } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import plugin from "../src/worker.js";
import manifest from "../src/manifest.js";

// Upstream-Paperclip führt Plugin-Konfiguration je Company; ctx.config.get()
// ohne companyId wird in setup() abgewiesen. Die Konfiguration kommt erst über
// onConfigChanged(config, { companyId }). Bis dahin darf kein Cloud-Lauf
// ungeschützt starten.

const config = {
  dpoUrl: "http://dpo.test:4711",
  sharedKey: "k",
  defaultMode: "required",
  providers: ["anthropic", "openai"],
  failClosedOnUnreachable: true,
};

type Def = {
  setup: (ctx: unknown) => Promise<void>;
  onConfigChanged: (c: Record<string, unknown>, ctx?: { companyId?: string }) => Promise<void>;
  onBeforeAdapterExecute: (input: Record<string, unknown>) => Promise<
    { block?: { reason: string }; env?: Record<string, string> } | void
  >;
};
const def = plugin.definition as unknown as Def;

function hookInput(adapterType: string) {
  return {
    agentId: "a1",
    companyId: "c1",
    runId: "r1",
    adapterType,
    runtimeConfig: {},
    adapterEnv: {},
    context: {},
  };
}

function upstreamHarness() {
  const harness = createTestHarness({ manifest, config });
  vi.spyOn(harness.ctx.config, "get").mockImplementation(async (...args: unknown[]) => {
    if (!args[0]) throw new Error('Plugin is not allowed to perform "config.get": company context is required');
    return config;
  });
  return harness;
}

describe("pii-proxy worker — Konfiguration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("Upstream-Host: setup() überlebt den abgewiesenen config.get()-Aufruf", async () => {
    await expect(def.setup(upstreamHarness().ctx)).resolves.toBeUndefined();
  });

  it("ohne Konfiguration wird ein Cloud-Lauf blockiert (fail-closed)", async () => {
    const harness = upstreamHarness();
    vi.spyOn(harness.ctx.config, "get").mockRejectedValue(new Error("plugin config not found"));
    await def.setup(harness.ctx);
    const result = await def.onBeforeAdapterExecute(hookInput("claude_local"));
    expect(result && "block" in result ? result.block?.reason : undefined).toBe("pii_proxy_not_configured");
  });

  it("ohne Konfiguration bleiben lokale Adapter unberührt", async () => {
    await def.setup(upstreamHarness().ctx);
    const result = await def.onBeforeAdapterExecute(hookInput("lmstudio_local"));
    expect(result).toBeUndefined();
  });

  it("nach onConfigChanged gilt die echte Konfiguration", async () => {
    await def.setup(upstreamHarness().ctx);
    await def.onConfigChanged(config, { companyId: "c1" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ status: "ok", classifier: "reachable" }), { status: 200, headers: { "content-type": "application/json" } }));
    const result = await def.onBeforeAdapterExecute(hookInput("claude_local"));
    expect(result && "block" in result ? result.block : undefined).toBeUndefined();
    expect(result && "env" in result ? result.env?.ANTHROPIC_BASE_URL : undefined).toMatch(/^http:\/\/dpo\.test:4711/);
  });

  it("ohne erneute Lieferung holt der Hook die Konfiguration mit der Company des Laufs nach", async () => {
    const harness = upstreamHarness();
    await def.setup(harness.ctx);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ status: "ok", classifier: "reachable" }), { status: 200, headers: { "content-type": "application/json" } }));
    const result = await def.onBeforeAdapterExecute(hookInput("claude_local"));
    expect(harness.ctx.config.get).toHaveBeenCalledWith("c1");
    expect(result && "block" in result ? result.block : undefined).toBeUndefined();
    expect(result && "env" in result ? result.env?.ANTHROPIC_BASE_URL : undefined).toMatch(/^http:\/\/dpo\.test:4711/);
  });

  it("Fork-Host: Konfiguration direkt aus setup()", async () => {
    const harness = createTestHarness({ manifest, config });
    await def.setup(harness.ctx);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ status: "ok", classifier: "reachable" }), { status: 200, headers: { "content-type": "application/json" } }));
    const result = await def.onBeforeAdapterExecute(hookInput("claude_local"));
    expect(result && "env" in result ? result.env?.ANTHROPIC_BASE_URL : undefined).toMatch(/^http:\/\/dpo\.test:4711/);
  });
});
