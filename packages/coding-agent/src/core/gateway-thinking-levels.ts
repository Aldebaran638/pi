//! Derives each model's thinkingLevelMap from the provider's own /models catalog,
//! so models.json never has to repeat which thinking levels a model accepts.

import type { ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai/providers/model-schema";

const LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Levels a model advertises, as the gateway's `model_info.supported_reasoning_efforts` lists them. */
export function thinkingLevelMapFromLevels(levels: readonly string[]): ThinkingLevelMap {
	const offered = new Set(levels.map((level) => level.trim().toLowerCase()));
	const map: ThinkingLevelMap = {};
	for (const level of LEVELS) map[level] = offered.has(level) ? level : null;
	return map;
}

/**
 * Per-model level maps from a `/models` payload. Entries the catalog does not
 * describe, and levels this client cannot express, are left out: the model then
 * keeps whatever models.json configured, and an unknown level never reaches the
 * wire.
 */
export function thinkingLevelMapsFromCatalog(payload: unknown): Map<string, ThinkingLevelMap> {
	const maps = new Map<string, ThinkingLevelMap>();
	if (typeof payload !== "object" || payload === null) return maps;
	const data = (payload as { data?: unknown }).data;
	if (!Array.isArray(data)) return maps;
	for (const entry of data) {
		if (typeof entry !== "object" || entry === null) continue;
		const id = (entry as { id?: unknown }).id;
		const info = (entry as { model_info?: unknown }).model_info;
		if (typeof id !== "string" || typeof info !== "object" || info === null) continue;
		const levels = (info as { supported_reasoning_efforts?: unknown }).supported_reasoning_efforts;
		if (!Array.isArray(levels)) continue;
		const offered = levels.flatMap((level) => {
			if (typeof level === "string") return [level];
			const effort = (level as { effort?: unknown } | null)?.effort;
			return typeof effort === "string" ? [effort] : [];
		});
		if (offered.length > 0) maps.set(id, thinkingLevelMapFromLevels(offered));
	}
	return maps;
}

/** Reads the catalog over the same base URL and key the provider's requests use. */
export async function fetchThinkingLevelMaps(
	baseUrl: string,
	apiKey: string,
	signal: AbortSignal,
): Promise<Map<string, ThinkingLevelMap> | undefined> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	const response = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` }, signal });
	if (!response.ok) return undefined;
	return thinkingLevelMapsFromCatalog(await response.json());
}
