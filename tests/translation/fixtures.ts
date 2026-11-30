import { randomUUID } from 'node:crypto'
import { pool } from '../../db/client.js'

export interface TranslationFixtureOptions { count?: number; language?: string; protocol?: 'mock' | 'openai_chat'; baseUrl?: string }
export interface TranslationFixture {
  ownerId: string; projectId: string; assetId: string; transcriptRunId: string; sourceVersionId: string;
  providerId: string; modelId: string;
  segments: { id: string; ordinal: number; startUs: number; endUs: number; text: string }[];
}
/** Synthetic, completed Phase 4B source. No provider or source-media processing is fabricated by the application. */
export async function translationFixture(ownerId: string, options: TranslationFixtureOptions = {}): Promise<TranslationFixture> {
  const projectId = randomUUID(), assetId = randomUUID(), pipelineId = randomUUID(), jobId = randomUUID(), attemptId = randomUUID(), artifactId = randomUUID(), transcriptRunId = randomUUID(), sourceVersionId = randomUUID()
  await pool.query("INSERT INTO projects(id,owner_id,title,type) VALUES($1,$2,'Translation test fixture','movie_recap')", [projectId, ownerId])
  await pool.query("INSERT INTO media_assets(id,owner_id,original_name,display_name,declared_mime,verified_mime,size,media_type,upload_status,validation_status,checksum,final_key,final_etag) VALUES($1,$2,'fixture.webm','fixture.webm','video/webm','video/webm',1024,'video','complete','pending_validation','AAAAAAAAAAAAAAAAAAAAAA==',$3,'fixture-etag')", [assetId, ownerId, `final/${ownerId}/${assetId}/${randomUUID()}`])
  await pool.query('INSERT INTO project_media(project_id,asset_id) VALUES($1,$2)', [projectId, assetId])
  await pool.query("INSERT INTO pipeline_config_versions(preset,version,definition_checksum,definition,algorithms) VALUES('full_analysis',1,$1,'{}','{}') ON CONFLICT(preset,version,definition_checksum) DO NOTHING", ['0'.repeat(64)])
  const { rows: [config] } = await pool.query("SELECT id FROM pipeline_config_versions WHERE preset='full_analysis' LIMIT 1")
  await pool.query("INSERT INTO pipeline_runs(id,owner_id,project_id,source_asset_id,pipeline_type,pipeline_version,preset,preset_version,config_version_id,input_config,source_fingerprint,state,progress,required_stages,optional_stages,idempotency_key,completed_at) VALUES($1,$2,$3,$4,'movie_analysis',1,'full_analysis',1,$5,'{}',$6,'completed',100,'[]','[]',$7,now())", [pipelineId, ownerId, projectId, assetId, config.id, 'a'.repeat(64), randomUUID()])
  await pool.query("INSERT INTO processing_jobs(id,owner_id,project_id,asset_id,type,status,idempotency_key,progress,attempt_count,max_attempts,output_metadata,completed_at) VALUES($1,$2,$3,$4,'audio_extract','completed',$5,100,1,3,'{}',now())", [jobId, ownerId, projectId, assetId, randomUUID()])
  await pool.query("INSERT INTO processing_attempts(id,job_id,number,status,started_at,completed_at) VALUES($1,$2,1,'completed',now(),now())", [attemptId, jobId])
  await pool.query("INSERT INTO processing_generated_artifacts(id,job_id,attempt_id,owner_id,kind,ordinal,object_key,mime_type,status,size_bytes,etag,checksum,metadata) VALUES($1,$2,$3,$4,'audio',0,$5,'audio/wav','ready',1024,'fixture-etag','AAAAAAAAAAAAAAAAAAAAAA==','{}')", [artifactId, jobId, attemptId, ownerId, `final/${ownerId}/${assetId}/${randomUUID()}`])
  const { rows: [provider] } = await pool.query("INSERT INTO ai_providers(name,provider_type,protocol,base_url,enabled,created_by) VALUES($1,'openai_compatible',$2,$3,true,$4) RETURNING id", [`Translation mock ${randomUUID()}`, options.protocol ?? 'mock', options.baseUrl ?? 'https://mock.invalid', ownerId])
  const { rows: [model] } = await pool.query("INSERT INTO ai_models(provider_id,model_id,display_name,capabilities,enabled,input_cost_per_million,output_cost_per_million,pricing_currency,pricing_unit,context_window,max_output_tokens) VALUES($1,'mock-translation-1','Mock translation','{translation}',true,'1.000000','2.000000','USD','per_million_tokens',128000,16000) RETURNING id", [provider.id])
  await pool.query("INSERT INTO ai_capability_routes(purpose,capability,primary_model_id,enabled) VALUES('translation','translation',$1,true) ON CONFLICT(purpose) DO UPDATE SET primary_model_id=EXCLUDED.primary_model_id,enabled=true", [model.id])
  const count = options.count ?? 3
  const language = options.language ?? 'en'
  await pool.query("INSERT INTO transcription_runs(id,owner_id,project_id,source_asset_id,manifest_run_id,audio_artifact_id,selected_audio_stream_index,source_start_us,source_duration_us,requested_language,state,progress,idempotency_key,execution_key,provider_id,provider_name,model_id,completed_at) VALUES($1,$2,$3,$4,$5,$6,1,0,$7,$8,'completed',100,$9,$10,$11,'Synthetic transcript fixture','fixture-stt',now())", [transcriptRunId, ownerId, projectId, assetId, pipelineId, artifactId, Math.max(1, count) * 2000000, language, randomUUID(), 'b'.repeat(64), provider.id])
  await pool.query("INSERT INTO transcript_versions(id,run_id,version,provenance,state,segment_count,language) VALUES($1,$2,1,'provider','published',$3,$4)", [sourceVersionId, transcriptRunId, count, language])
  const segments = Array.from({ length: count }, (_, ordinal) => ({ id: randomUUID(), ordinal, startUs: ordinal * 2000000 + 123, endUs: ordinal * 2000000 + 1500456, text: language === 'my' ? `မင်္ဂလာပါ ${ordinal}` : `Hello world ${ordinal}` }))
  for (const segment of segments) await pool.query('INSERT INTO transcript_segments(id,version_id,ordinal,start_us,end_us,text) VALUES($1,$2,$3,$4,$5,$6)', [segment.id, sourceVersionId, segment.ordinal, segment.startUs, segment.endUs, segment.text])
  await pool.query('UPDATE transcription_runs SET active_version_id=$2 WHERE id=$1', [transcriptRunId, sourceVersionId])
  return { ownerId, projectId, assetId, transcriptRunId, sourceVersionId, providerId: provider.id as string, modelId: model.id as string, segments }
}

export async function removeTranslationFixture(ownerId: string) {
  await pool.query("DELETE FROM ai_capability_routes WHERE purpose='translation' AND primary_model_id IN (SELECT id FROM ai_models WHERE provider_id IN (SELECT id FROM ai_providers WHERE created_by=$1))", [ownerId])
  await pool.query('DELETE FROM translation_runs WHERE owner_id=$1', [ownerId])
  await pool.query('DELETE FROM transcription_runs WHERE owner_id=$1', [ownerId])
  await pool.query('DELETE FROM ai_request_usage WHERE owner_id=$1', [ownerId])
  await pool.query('DELETE FROM ai_providers WHERE created_by=$1', [ownerId])
  await pool.query('DELETE FROM users WHERE id=$1', [ownerId])
}
