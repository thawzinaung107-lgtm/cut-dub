import { z } from "zod";
import { MediaApiError } from "./media";
import type { RecapCreate, RecapRun, RecapVersion, RecapLinePage, RecapProviderPreview } from "../../shared/recap";
export type { RecapRun, RecapVersion, RecapLinePage, RecapProviderPreview } from "../../shared/recap";
const run = z.object({
    id: z.string(),
    projectId: z.string(),
    sourceKind: z.enum(["transcript", "translation"]),
    sourceRunId: z.string(),
    sourceVersionId: z.string(),
    sourceLanguage: z.string(),
    targetLanguage: z.string(),
    style: z.enum(["neutral", "engaging", "dramatic"]),
    length: z.enum(["short", "standard", "detailed"]),
    state: z.enum(["queued", "generating", "completed", "failed", "cancelled", "outcome_unknown"]),
    progress: z.number(),
    batchCount: z.number(),
    completedBatches: z.number(),
    segmentCount: z.number(),
    providerId: z.string(),
    provider: z.string(),
    model: z.string(),
    protocol: z.string(),
    contractVersion: z.number(),
    adapterVersion: z.number(),
    promptVersion: z.number(),
    activeVersionId: z.string().nullable(),
    failure: z.object({
        code: z.string(),
        retryable: z.boolean()
    }).nullable(),
    createdAt: z.string(),
    completedAt: z.string().nullable()
});
const version = z.object({
    id: z.string(),
    runId: z.string(),
    version: z.number(),
    provenance: z.enum(["provider", "manual"]),
    lineCount: z.number(),
    createdAt: z.string(),
    createdBy: z.string().nullable(),
    checksum: z.string()
});
const line = z.object({
    id: z.string(),
    versionId: z.string(),
    ordinal: z.number(),
    text: z.string(),
    sourceSegmentIds: z.array(z.string()),
    grounding: z.enum(["source", "connective"]),
    startUs: z.number().nullable(),
    endUs: z.number().nullable(),
    provenance: z.enum(["provider", "manual"])
});
const pageSchema = z.object({
    version: z.number(),
    versionId: z.string(),
    lines: z.array(line),
    page: z.number(),
    pageSize: z.number(),
    total: z.number(),
    hasMore: z.boolean()
});
async function request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal, method = "GET", body?: unknown, key?: string, text = false): Promise<T> {
    const headers = new Headers({
        Accept: text ? "text/plain, application/json;q=0.9" : "application/json"
    });
    if (body !== undefined) {
        headers.set("Content-Type", "application/json");
        headers.set("Idempotency-Key", key ?? crypto.randomUUID());
        const csrf = document.cookie.split(";").map(x => x.trim()).find(x => x.startsWith("capdub_csrf="))?.slice(12);
        if (csrf)
            headers.set("X-CSRF-Token", csrf);
    }
    let response: Response;
    try {
        response = await fetch(path, {
            method,
            headers,
            credentials: "include",
            signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    }
    catch (cause) {
        if (signal.aborted)
            throw cause;
        throw new MediaApiError("NETWORK_ERROR");
    }
    if (!response.ok) {
        const error = z.object({
            error: z.string()
        }).safeParse(await response.json().catch(() => null));
        throw new MediaApiError(error.success ? error.data.error : "REQUEST_FAILED", response.status);
    }
    const parsed = schema.safeParse(text ? await response.text() : await response.json().catch(() => null));
    if (!parsed.success)
        throw new MediaApiError("INVALID_RESPONSE");
    return parsed.data;
}
const project = (id: string) => `/api/v1/projects/${encodeURIComponent(id)}/recaps`;
const path = (id: string) => `/api/v1/recaps/${encodeURIComponent(id)}`;
export type RecapEdit = {
    op: "text";
    lineId: string;
    text: string;
} | {
    op: "insert";
    index: number;
    text: string;
    sourceSegmentIds: string[];
    grounding: "connective" | "source";
} | {
    op: "delete";
    lineId: string;
} | {
    op: "reorder";
    lineIds: string[];
};
export const recapApi = {
    provider: (id: string, s: AbortSignal): Promise<{
        provider: RecapProviderPreview;
    }> => request(`${project(id)}/provider-preview`, z.object({
        provider: z.object({
            providerId: z.string(),
            provider: z.string(),
            model: z.string(),
            protocol: z.string()
        })
    }), s),
    start: (id: string, body: RecapCreate, key: string, s: AbortSignal): Promise<{
        run: RecapRun;
    }> => request(project(id), z.object({
        run
    }), s, "POST", body, key),
    list: async (id: string, s: AbortSignal): Promise<{
        runs: RecapRun[];
    }> => {
        const runs: RecapRun[] = [];
        for (let page = 1;; page++) {
            const result = await request(`${project(id)}?page=${page}&pageSize=50`, z.object({
                runs: z.array(run),
                hasMore: z.boolean()
            }), s);
            runs.push(...result.runs);
            if (!result.hasMore)
                return {
                    runs
                };
        }
    },
    versions: (id: string, s: AbortSignal): Promise<{
        versions: RecapVersion[];
    }> => request(`${path(id)}/versions`, z.object({
        versions: z.array(version)
    }), s),
    lines: (id: string, v: number, page: number, s: AbortSignal): Promise<RecapLinePage> => request(`${path(id)}/lines?version=${v}&page=${page}&pageSize=50`, pageSchema, s),
    edit: (id: string, edit: RecapEdit, expectedVersion: number, s: AbortSignal): Promise<{
        version: RecapVersion;
    }> => request(`${path(id)}/lines`, z.object({
        version
    }), s, "PATCH", {
        ...edit,
        expectedVersion
    }),
    cancel: (id: string, s: AbortSignal): Promise<{
        run: RecapRun;
    }> => request(`${path(id)}/cancel`, z.object({
        run
    }), s, "POST", {}),
    retry: (id: string, s: AbortSignal): Promise<{
        run: RecapRun;
    }> => request(`${path(id)}/retry`, z.object({
        run
    }), s, "POST", {}),
    export: (id: string, v: number, s: AbortSignal) => request(`${path(id)}/export?version=${v}`, z.string(), s, "GET", undefined, undefined, true),
};
export const recapErrorCode = (cause: unknown) => cause instanceof MediaApiError ? cause.code : "REQUEST_FAILED";
