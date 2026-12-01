import { randomUUID } from 'node:crypto'
import { pool } from '../../db/client.js'
import { translationFixture, removeTranslationFixture, type TranslationFixture } from '../translation/fixtures.js'
import { createTranslation, listTranslationVersions } from '../../server/translation/service.js'
import { processTranslationRun } from '../../server/translation/worker.js'

export async function recapFixture(ownerId: string, count = 3): Promise<TranslationFixture> {
  const f = await translationFixture(ownerId, { count })
  await pool.query("UPDATE ai_models SET capabilities='{translation,recap}' WHERE id=$1", [f.modelId])
  await pool.query("INSERT INTO ai_capability_routes(purpose,capability,primary_model_id,enabled) VALUES('recap','recap',$1,true) ON CONFLICT(purpose) DO UPDATE SET primary_model_id=EXCLUDED.primary_model_id,enabled=true", [f.modelId])
  return f
}
export const recapBody = (f: TranslationFixture) => ({ sourceKind: 'transcript' as const, sourceRunId: f.transcriptRunId, sourceVersionId: f.sourceVersionId, targetLanguage: 'my', style: 'neutral' as const, length: 'standard' as const, consent: true as const, expectedProviderId: f.providerId })
export async function translatedSource(f: TranslationFixture) {
  const run = await createTranslation(f.ownerId, f.projectId, randomUUID(), { transcriptRunId: f.transcriptRunId, sourceVersionId: f.sourceVersionId, sourceLanguage: 'en', targetLanguage: 'my', consent: true, expectedProviderId: f.providerId })
  for (;;) {
    const { rows: [row] } = await pool.query('SELECT state,dispatch_generation FROM translation_runs WHERE id=$1', [run.id])
    if (row.state !== 'queued') { if (row.state !== 'completed') throw new Error(`Synthetic translation failed: ${row.state}`); break }
    await processTranslationRun({ runId: run.id, generation: row.dispatch_generation })
  }
  return { run, version: (await listTranslationVersions(f.ownerId, run.id)).versions[0]! }
}
export async function removeRecapFixture(ownerId: string) {
  await pool.query("DELETE FROM ai_capability_routes WHERE purpose='recap' AND primary_model_id IN (SELECT id FROM ai_models WHERE provider_id IN (SELECT id FROM ai_providers WHERE created_by=$1))", [ownerId])
  await pool.query('DELETE FROM recap_runs WHERE owner_id=$1', [ownerId])
  await removeTranslationFixture(ownerId)
}
