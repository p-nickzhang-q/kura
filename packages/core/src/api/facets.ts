/**
 * 筛选面板候选值的只读 service (与电脑端 itemFacets 同一口径)。
 */
import type { Runtime } from "../runtime";
import { itemFacets } from "../tasks/scrape";
import type { JsonValue } from "./types";
import { LAN_FACETS_DEFAULT_LIMIT, LAN_FACETS_MAX_LIMIT } from "./items";

function clampFacetLimit(value: unknown, fallback: number, min: number, max: number): number {
  if (value === null || value === undefined || String(value).trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export interface FacetsApiInput {
  limit?: number;
  libraryId?: number;
}

/** GET /api/facets 的 service: limit 收在 1..200, 缺省 200 (与管理端一致)。 */
export function facetsApi(rt: Runtime, input: FacetsApiInput = {}): JsonValue {
  const limit = clampFacetLimit(input.limit, LAN_FACETS_DEFAULT_LIMIT, 1, LAN_FACETS_MAX_LIMIT);
  const libraryId = typeof input.libraryId === "number" && Number.isSafeInteger(input.libraryId)
    ? input.libraryId
    : undefined;
  const facets = libraryId === undefined ? itemFacets(rt, { limit }) : itemFacets(rt, { limit, libraryId });
  return { ...facets, limit } as unknown as JsonValue;
}

/** 旧 LAN 端点的传输适配: 从 query 的 limit 解析后调用 facetsApi (空串按缺省)。 */
export function listLanFacets(rt: Runtime, params: URLSearchParams = new URLSearchParams()): JsonValue {
  const raw = params.get("limit");
  const input = raw === null || raw.trim() === "" ? undefined : Number(raw);
  return facetsApi(rt, { limit: input });
}

export function facetsApiFromQuery(rt: Runtime, params: URLSearchParams): JsonValue {
  return listLanFacets(rt, params);
}
