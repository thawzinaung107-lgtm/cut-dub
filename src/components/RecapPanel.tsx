import "../lib/recapLocale";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { recapCreateSchema } from "../../shared/recap";
import { recapApi, recapErrorCode, type RecapEdit, type RecapRun, type RecapVersion, type RecapLinePage, type RecapProviderPreview } from "../lib/recap";
import { translationApi, type TranslationRun, type TranslationVersion } from "../lib/translation";
import type { TranscriptVersion } from "../lib/transcription";
import "./RecapPanel.css";
interface Props {
    projectId: string;
    transcriptRunId: string | null;
    sourceVersions: readonly TranscriptVersion[];
    selectedSourceVersion: number | undefined;
    sourceLanguage: string | null;
}
export default function RecapPanel(props: Props) {
    return <Panel key={props.projectId} {...props}/>;
}
function Panel({ projectId, transcriptRunId, sourceVersions, selectedSourceVersion, sourceLanguage }: Props) {
    const { t } = useTranslation("recap");
    const [kind, setKind] = useState<"transcript" | "translation">("transcript");
    const [translationId, setTranslationId] = useState("");
    const [translations, setTranslations] = useState<TranslationRun[]>([]);
    const [translationVersions, setTranslationVersions] = useState<TranslationVersion[]>([]);
    const [sourceId, setSourceId] = useState("");
    const [target, setTarget] = useState(sourceLanguage === "en" ? "my" : "en");
    const [style, setStyle] = useState<"neutral" | "engaging" | "dramatic">("neutral");
    const [length, setLength] = useState<"short" | "standard" | "detailed">("standard");
    const [provider, setProvider] = useState<RecapProviderPreview | null>(null);
    const [consent, setConsent] = useState(false);
    const [runs, setRuns] = useState<RecapRun[]>([]);
    const [runId, setRunId] = useState("");
    const [versions, setVersions] = useState<RecapVersion[]>([]);
    const [revision, setRevision] = useState<number | null>(null);
    const [data, setData] = useState<RecapLinePage | null>(null);
    const [page, setPage] = useState(1);
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const [insertDrafts, setInsertDrafts] = useState<Record<string, string>>({});
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [refresh, setRefresh] = useState(0);
    const epoch = useRef(0), controllers = useRef(new Set<AbortController>()), pending = useRef<{
        signature: string;
        key: string;
    } | null>(null);
    const selected = runs.find(x => x.id === runId), active = selected?.activeVersionId, editable = selected?.state === "completed" && data?.versionId === active;
    const sourceRun = kind === "transcript" ? transcriptRunId : translationId;
    const choices = kind === "transcript" ? sourceVersions : translationVersions;
    const draftPrefix = `${runId}:${revision}:`;
    function invalidate() {
        epoch.current++;
        for (const c of controllers.current)
            c.abort();
        controllers.current.clear();
        setBusy(false);
        setError("");
        setNotice("");
    }
    useEffect(() => () => {
        epoch.current++;
        for (const c of controllers.current)
            c.abort();
    }, []);
    useEffect(() => {
        if (kind === "transcript")
            setSourceId((sourceVersions.find(v => v.version === selectedSourceVersion) ?? sourceVersions[0])?.id ?? "");
    }, [kind, transcriptRunId, sourceVersions, selectedSourceVersion]);
    useEffect(() => {
        setConsent(false);
    }, [kind, sourceRun, sourceId, target, style, length, provider?.providerId]);
    useEffect(() => {
        const c = new AbortController();
        let timer: number;
        async function poll() {
            const captured = epoch.current;
            try {
                const [r, tr] = await Promise.all([recapApi.list(projectId, c.signal), translationApi.list(projectId, c.signal)]);
                if (c.signal.aborted || captured !== epoch.current || controllers.current.size)
                    return;
                setRuns(r.runs);
                setRunId(id => id || r.runs[0]?.id || "");
                const completed = tr.runs.filter(x => x.state === "completed");
                setTranslations(completed);
                setTranslationId(id => id || completed[0]?.id || "");
            }
            catch (e) {
                if (!c.signal.aborted && captured === epoch.current)
                    setError(recapErrorCode(e));
            }
            finally {
                if (!c.signal.aborted)
                    timer = window.setTimeout(() => void poll(), 2000);
            }
        }
        void poll();
        return () => {
            c.abort();
            window.clearTimeout(timer);
        };
    }, [projectId]);
    useEffect(() => {
        const c = new AbortController();
        setTranslationVersions([]);
        if (kind !== "translation" || !translationId)
            return () => c.abort();
        setSourceId("");
        void translationApi.versions(translationId, c.signal).then(r => {
            if (c.signal.aborted)
                return;
            setTranslationVersions(r.versions);
            setSourceId((r.versions.find(v => v.id === translations.find(x => x.id === translationId)?.activeVersionId) ?? r.versions[0])?.id ?? "");
        }).catch(e => {
            if (!c.signal.aborted)
                setError(recapErrorCode(e));
        });
        return () => c.abort();
    }, [kind, translationId, translations.find(x => x.id === translationId)?.activeVersionId]);
    useEffect(() => {
        const c = new AbortController();
        if (!runId)
            return () => c.abort();
        void recapApi.versions(runId, c.signal).then(r => {
            if (c.signal.aborted)
                return;
            setVersions(r.versions);
            setRevision(v => v ?? r.versions.find(x => x.id === active)?.version ?? null);
        }).catch(e => {
            if (!c.signal.aborted)
                setError(recapErrorCode(e));
        });
        return () => c.abort();
    }, [runId, active, refresh]);
    useEffect(() => {
        const c = new AbortController();
        setData(null);
        if (!runId || revision === null)
            return () => c.abort();
        void recapApi.lines(runId, revision, page, c.signal).then(r => {
            if (!c.signal.aborted)
                setData(r);
        }).catch(e => {
            if (!c.signal.aborted)
                setError(recapErrorCode(e));
        });
        return () => c.abort();
    }, [runId, revision, page, refresh]);
    async function perform(action: (s: AbortSignal, current: () => boolean) => Promise<void>) {
        if (controllers.current.size)
            return;
        const c = new AbortController(), captured = ++epoch.current;
        controllers.current.add(c);
        const current = () => !c.signal.aborted && captured === epoch.current;
        setBusy(true);
        setError("");
        setNotice("");
        try {
            await action(c.signal, current);
        }
        catch (e) {
            if (current())
                setError(recapErrorCode(e));
        }
        finally {
            controllers.current.delete(c);
            if (current()) {
                setBusy(false);
                epoch.current++;
            }
        }
    }
    function update(run: RecapRun) {
        setRuns(old => [run, ...old.filter(x => x.id !== run.id)]);
    }
    function chooseRun(id: string) {
        invalidate();
        setRunId(id);
        setVersions([]);
        setRevision(null);
        setData(null);
        setPage(1);
    }
    function chooseVersion(v: number) {
        invalidate();
        setRevision(v);
        setPage(1);
        setData(null);
    }
    function start() {
        if (!provider || !consent)
            return;
        const parsed = recapCreateSchema.safeParse({
            sourceKind: kind,
            sourceRunId: sourceRun,
            sourceVersionId: sourceId,
            targetLanguage: target,
            style,
            length,
            consent: true,
            expectedProviderId: provider.providerId
        });
        if (!parsed.success) {
            setError("INVALID_RECAP_REQUEST");
            return;
        }
        const signature = JSON.stringify(parsed.data);
        if (pending.current?.signature !== signature)
            pending.current = {
                signature,
                key: crypto.randomUUID()
            };
        const key = pending.current.key;
        void perform(async (s, current) => {
            const r = await recapApi.start(projectId, parsed.data, key, s);
            if (!current())
                return;
            pending.current = null;
            update(r.run);
            setRunId(r.run.id);
            setVersions([]);
            setRevision(null);
            setData(null);
            setPage(1);
            setConsent(false);
        });
    }
    function edit(op: RecapEdit, clearKey?: string) {
        if (!data || !editable)
            return;
        const expected = data.version;
        void perform(async (s, current) => {
            const r = await recapApi.edit(runId, op, expected, s);
            if (!current())
                return;
            setDrafts(old => {
                const next = {
                    ...old
                };
                for (const [key, value] of Object.entries(old))
                    if (key.startsWith(draftPrefix) && key !== clearKey)
                        next[`${runId}:${r.version.version}:${key.slice(draftPrefix.length)}`] = value;
                if (clearKey)
                    delete next[clearKey];
                return next;
            });
            setInsertDrafts(old => ({
                ...old,
                [`${runId}:${r.version.version}`]: op.op === "insert" ? "" : old[`${runId}:${expected}`] ?? ""
            }));
            setVersions(old => [r.version, ...old]);
            setRuns(old => old.map(x => x.id === runId ? {
                ...x,
                activeVersionId: r.version.id
            } : x));
            setRevision(r.version.version);
            setNotice("saved");
        });
    }
    function move(lineId: string, delta: number) {
        if (!data || !editable)
            return;
        const expected = data.version;
        void perform(async (s, current) => {
            const ids: string[] = [];
            for (let p = 1;; p++) {
                const r = await recapApi.lines(runId, expected, p, s);
                ids.push(...r.lines.map(x => x.id));
                if (!r.hasMore)
                    break;
            }
            const index = ids.indexOf(lineId), next = index + delta;
            if (index < 0 || next < 0 || next >= ids.length)
                return;
            [ids[index], ids[next]] = [ids[next], ids[index]];
            const r = await recapApi.edit(runId, {
                op: "reorder",
                lineIds: ids
            }, expected, s);
            if (!current())
                return;
            setDrafts(old => {
                const result = {
                    ...old
                };
                for (const [k, v] of Object.entries(old))
                    if (k.startsWith(draftPrefix))
                        result[`${runId}:${r.version.version}:${k.slice(draftPrefix.length)}`] = v;
                return result;
            });
            setInsertDrafts(old => ({
                ...old,
                [`${runId}:${r.version.version}`]: old[`${runId}:${expected}`] ?? ""
            }));
            setVersions(old => [r.version, ...old]);
            setRuns(old => old.map(x => x.id === runId ? {
                ...x,
                activeVersionId: r.version.id
            } : x));
            setRevision(r.version.version);
            setNotice("saved");
        });
    }
    const insertKey = `${runId}:${revision}`, insert = insertDrafts[insertKey] ?? "";
    return <section className="recap-panel" data-testid="recap-panel"><h2>{t("title")}</h2><p>{t("intro")}</p>{error && <p role="alert">{t(`errors.${error}`, {
        defaultValue: t("errors.REQUEST_FAILED")
    })}</p>}{notice && <p role="status">{t(notice)}</p>}
 <div className="recap-controls"><label>{t("sourceKind")}<select data-testid="recap-source-kind" value={kind} disabled={busy} onChange={e => {
        invalidate();
        setKind(e.target.value as typeof kind);
    }}>{(["transcript", "translation"] as const).map(x => <option key={x} value={x}>{t(`kinds.${x}`)}</option>)}</select></label>
 {kind === "translation" && <label>{t("translationRun")}<select value={translationId} disabled={busy} onChange={e => setTranslationId(e.target.value)}>{translations.map(x => <option key={x.id} value={x.id}>{x.targetLanguage} · {x.id.slice(0, 8)}</option>)}</select></label>}
 <label>{t("sourceVersion")}<select data-testid="recap-source-version" value={sourceId} disabled={busy} onChange={e => setSourceId(e.target.value)}><option value="" disabled>{t("chooseSource")}</option>{choices.map(x => <option key={x.id} value={x.id}>{t("versionNumber", {
        version: x.version
    })}</option>)}</select></label>
 <label>{t("targetLanguage")}<select data-testid="recap-target-language" value={["en", "my"].includes(target) ? target : "custom"} disabled={busy} onChange={e => setTarget(e.target.value === "custom" ? "" : e.target.value)}><option value="en">{t("languages.en")}</option><option value="my">{t("languages.my")}</option><option value="custom">{t("languages.custom")}</option></select>{!["en", "my"].includes(target) && <input aria-label={t("languageCode")} placeholder={t("codeHint")} value={target} maxLength={48} disabled={busy} onChange={e => setTarget(e.target.value.toLowerCase())}/>}</label>
 <label>{t("style")}<select value={style} disabled={busy} onChange={e => setStyle(e.target.value as typeof style)}>{(["neutral", "engaging", "dramatic"] as const).map(x => <option key={x} value={x}>{t(`styles.${x}`)}</option>)}</select></label><label>{t("length")}<select value={length} disabled={busy} onChange={e => setLength(e.target.value as typeof length)}>{(["short", "standard", "detailed"] as const).map(x => <option key={x} value={x}>{t(`lengths.${x}`)}</option>)}</select></label></div>
 {!sourceId && <p>{t("sourceRequired")}</p>}<button className="project-secondary" disabled={busy || !sourceId} onClick={() => void perform(async (s, current) => {
        const r = await recapApi.provider(projectId, s);
        if (current()) {
            setProvider(r.provider);
            setConsent(false);
        }
    })}>{t("reviewProvider")}</button>
 {provider && <div className="recap-consent"><p>{t("providerNotice", {
        provider: provider.provider,
        model: provider.model
    })}</p><p>{t("textNotice")}</p><label><input type="checkbox" checked={consent} disabled={busy} onChange={e => setConsent(e.target.checked)}/>{t("consent", {
        provider: provider.provider
    })}</label><button className="project-primary" disabled={busy || !consent || !sourceId} onClick={start}>{t("start")}</button></div>}
 {!!runs.length && <label>{t("run")}<select aria-label={t("run")} value={runId} onChange={e => chooseRun(e.target.value)}>{runs.map(x => <option key={x.id} value={x.id}>{t(`kinds.${x.sourceKind}`)} · {x.targetLanguage} · {x.id.slice(0, 8)} · {t(`state.${x.state}`)}</option>)}</select></label>}
 {selected && <><div role="status"><strong data-testid="recap-state">{t(`state.${selected.state}`)}</strong><p>{t("progress", {
        progress: selected.progress,
        current: selected.completedBatches,
        total: selected.batchCount
    })}</p><progress aria-label={t("progressLabel")} value={selected.progress} max={100}/></div><p>{t("pinnedSource", {
        id: selected.sourceVersionId,
        source: selected.sourceLanguage,
        target: selected.targetLanguage
    })}</p><p className="recap-badge">{t("audit", {
        provider: selected.provider,
        model: selected.model,
        contract: selected.contractVersion,
        adapter: selected.adapterVersion,
        prompt: selected.promptVersion
    })}</p>{selected.failure && <p role="alert">{t(`errors.${selected.failure.code}`, {
        defaultValue: t("errors.REQUEST_FAILED")
    })}</p>}{selected.state === "outcome_unknown" && <p>{t("outcomeUnknown")}</p>}{selected.failure?.retryable && <button className="project-secondary" disabled={busy} onClick={() => void perform(async (s, c) => {
        const r = await recapApi.retry(runId, s);
        if (c())
            update(r.run);
    })}>{t("retry")}</button>}{["queued", "generating"].includes(selected.state) && <button className="project-secondary" disabled={busy} onClick={() => void perform(async (s, c) => {
        const r = await recapApi.cancel(runId, s);
        if (c())
            update(r.run);
    })}>{t("cancelRun")}</button>}
 <div className="recap-toolbar"><label>{t("revision")}<select aria-label={t("revision")} value={revision ?? ""} onChange={e => chooseVersion(Number(e.target.value))}><option value="" disabled>{t("noRevision")}</option>{versions.map(x => <option key={x.id} value={x.version}>{t("versionNumber", {
        version: x.version
    })} · {t(`provenance.${x.provenance}`)}</option>)}</select></label><button className="project-secondary" disabled={busy} onClick={() => {
        invalidate();
        setRefresh(x => x + 1);
    }}>{t("refresh")}</button><button className="project-secondary" disabled={busy || revision === null} onClick={() => void perform(async (s, c) => {
        const text = await recapApi.export(runId, revision!, s);
        if (!c())
            return;
        const url = URL.createObjectURL(new Blob([text], {
            type: "text/plain;charset=utf-8"
        }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `recap-${runId}-v${revision}.txt`;
        a.click();
        URL.revokeObjectURL(url);
    })}>{t("download")}</button></div>
 {revision !== null && !editable && <p>{t("historical")}</p>}{data && <><ol className="recap-lines" start={(page - 1) * data.pageSize + 1}>{data.lines.map(line => {
        const key = draftPrefix + line.id, text = drafts[key] ?? line.text;
        return <li key={line.id} className="recap-line"><label>{t("lineNumber", {
            number: line.ordinal + 1
        })}<textarea lang={selected.targetLanguage} value={text} readOnly={!editable} disabled={busy} maxLength={8000} onChange={e => setDrafts(old => ({
            ...old,
            [key]: e.target.value
        }))}/></label><p>{t(`grounding.${line.grounding}`)}</p>{line.sourceSegmentIds.length > 0 && <details><summary>{t("references", {
            count: line.sourceSegmentIds.length
        })}</summary><ul>{line.sourceSegmentIds.map(id => <li key={id}><code>{id}</code></li>)}</ul></details>}{line.startUs !== null && <p>{t("timing", {
            start: line.startUs / 1000000,
            end: (line.endUs ?? line.startUs) / 1000000
        })}</p>}{editable && <div className="recap-toolbar"><button className="project-primary" disabled={busy || text === line.text || !text.trim()} onClick={() => edit({
            op: "text",
            lineId: line.id,
            text
        }, key)}>{t("save")}</button><button className="project-secondary" disabled={busy || drafts[key] === undefined} onClick={() => setDrafts(old => {
            const next = {
                ...old
            };
            delete next[key];
            return next;
        })}>{t("discard")}</button><button className="project-secondary" disabled={busy} onClick={() => edit({
            op: "delete",
            lineId: line.id
        }, key)}>{t("delete")}</button><button className="project-secondary" disabled={busy || line.ordinal === 0} onClick={() => move(line.id, -1)}>{t("up")}</button><button className="project-secondary" disabled={busy || line.ordinal === data.total - 1} onClick={() => move(line.id, 1)}>{t("down")}</button></div>}</li>;
    })}</ol><nav className="recap-toolbar" aria-label={t("pagination")}><button className="project-secondary" disabled={busy || page <= 1} onClick={() => {
        invalidate();
        setPage(x => x - 1);
    }}>{t("previous")}</button><span>{t("page", {
        page,
        total: data.total
    })}</span><button className="project-secondary" disabled={busy || !data.hasMore} onClick={() => {
        invalidate();
        setPage(x => x + 1);
    }}>{t("next")}</button></nav>{editable && <label>{t("insert")}<textarea aria-label={t("insert")} value={insert} disabled={busy} maxLength={8000} onChange={e => setInsertDrafts(old => ({
        ...old,
        [insertKey]: e.target.value
    }))}/><button className="project-primary" disabled={busy || !insert.trim()} onClick={() => edit({
        op: "insert",
        index: data.total,
        text: insert,
        sourceSegmentIds: [],
        grounding: "connective"
    })}>{t("add")}</button></label>}</>}</>}
 </section>;
}
