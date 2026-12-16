import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { thinkingLevelMapFromLevels, thinkingLevelMapsFromCatalog } from "../src/core/gateway-thinking-levels.ts";
import { ModelConfig } from "../src/core/model-config.ts";
import { composeModelProvider } from "../src/core/provider-composer.ts";

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	vi.unstubAllGlobals();
});

/** models.json with the levels left to the gateway instead of hand-written per model. */
async function gatewayProvider() {
	const directory = mkdtempSync(join(tmpdir(), "pi-gateway-levels-"));
	directories.push(directory);
	const path = join(directory, "models.json");
	writeFileSync(
		path,
		JSON.stringify({
			providers: {
				gw: {
					baseUrl: "https://gateway.test/v1",
					api: "openai-responses",
					apiKey: "key",
					thinkingLevels: "gateway",
					models: [{ id: "gpt-6.3-astra", reasoning: true }],
				},
			},
		}),
	);
	const config = await ModelConfig.load(path);
	expect(config.getError()).toBeUndefined();
	return composeModelProvider("gw", undefined, config, undefined);
}

describe("thinkingLevelMapFromLevels", () => {
	it("keeps levels the gateway offers and hides the rest", () => {
		expect(thinkingLevelMapFromLevels(["low", "medium", "high", "xhigh", "max"])).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
	});

	it("drops levels this client cannot express instead of inventing one", () => {
		const map = thinkingLevelMapFromLevels(["low", "ultra", "persistent"]);
		expect(map.max).toBeNull();
		expect(Object.values(map)).not.toContain("ultra");
	});
});

describe("thinkingLevelMapsFromCatalog", () => {
	it("reads model_info.supported_reasoning_efforts per model", () => {
		const maps = thinkingLevelMapsFromCatalog({
			data: [
				{ id: "gpt-6.3-astra", model_info: { supported_reasoning_efforts: ["low", "max"] } },
				{ id: "gpt-image-2.5", model_info: { supported_reasoning_efforts: [] } },
				{ id: "plain" },
			],
		});
		expect([...maps.keys()]).toEqual(["gpt-6.3-astra"]);
		expect(maps.get("gpt-6.3-astra")).toMatchObject({ low: "low", max: "max", off: null, minimal: null });
	});

	it("accepts object entries with an effort field", () => {
		const maps = thinkingLevelMapsFromCatalog({
			data: [{ id: "m", model_info: { supported_reasoning_efforts: [{ effort: "high" }] } }],
		});
		expect(maps.get("m")?.high).toBe("high");
	});
});

describe("gateway-derived thinking levels", () => {
	it("unmapped models keep the client defaults before the catalog is read", async () => {
		const provider = await gatewayProvider();
		expect(provider.getModels()[0]?.thinkingLevelMap).toBeUndefined();
	});

	it("applies the catalog levels after a refresh", async () => {
		const fetchMock = vi.fn(async () =>
			Response.json({
				data: [{ id: "gpt-6.3-astra", model_info: { supported_reasoning_efforts: ["low", "medium", "max"] } }],
			}),
		);
		vi.stubGlobal("fetch", fetchMock);
		const provider = await gatewayProvider();
		await provider.refreshModels?.({
			credential: { type: "api_key", key: "key" },
			publish: async (publication) => {
				publication.update?.();
				return true;
			},
			allowNetwork: true,
			signal: new AbortController().signal,
			baseUrl: "https://gateway.test/v1",
		});
		expect(fetchMock).toHaveBeenCalledWith(
			"https://gateway.test/v1/models",
			expect.objectContaining({ headers: { Authorization: "Bearer key" } }),
		);
		expect(provider.getModels()[0]?.thinkingLevelMap).toMatchObject({
			low: "low",
			medium: "medium",
			max: "max",
			off: null,
			minimal: null,
			high: null,
			xhigh: null,
		});
	});
});
