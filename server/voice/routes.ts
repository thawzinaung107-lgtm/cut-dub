import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth, requireCsrf } from '../auth/routes.js'
import { AiGatewayError } from '../ai/gateway.js'
import { VoiceAdapterError } from '../ai/voice-adapters.js'
import { voiceCreateSchema } from '../../shared/voice.js'
import { VoiceError, parseVoice as parse, uuid } from './schema.js'
import { createVoice,getVoice,listVoiceRuns,listVoices,previewVoice,cancelVoice,retryVoice,regenerateVoiceLine,listVoiceVersions,voiceTimeline,voiceExport,voiceAudioAccess } from './service.js'
const runParams=z.object({id:uuid}).strict(),projectParams=z.object({projectId:uuid}).strict(),lineParams=z.object({id:uuid,lineId:uuid}).strict(),empty=z.object({}).strict(),versionQuery=z.object({version:z.coerce.number().int().positive().optional()}).strict()
export async function registerVoiceRoutes(app:FastifyInstance):Promise<void>{
 app.setErrorHandler<FastifyError>((error,request,reply)=>{if(error instanceof VoiceError||error instanceof AiGatewayError||error instanceof VoiceAdapterError){const status=error instanceof VoiceAdapterError?error.status===429?429:503:error.status;return reply.code(status).send({error:error.code})}if(error.statusCode===429)return reply.code(429).send({error:'RATE_LIMITED'});if(error.statusCode===400||error.statusCode===415)return reply.code(400).send({error:'INVALID_VOICE_REQUEST'});request.log.error({code:'VOICE_INTERNAL_ERROR'},'Voice request failed');return reply.code(500).send({error:'VOICE_INTERNAL_ERROR'})})
 const config={rateLimit:{max:120,timeWindow:'1 minute',keyGenerator:(r:FastifyRequest)=>`voice:${r.ip}`}},read={bodyLimit:16384,preHandler:[requireAuth],config},write={bodyLimit:16384,preHandler:[requireAuth,requireCsrf],config},path='/api/v1/voice-runs/:id',project='/api/v1/projects/:projectId/voice-runs'
 app.get('/api/v1/voices',read,async()=>listVoices())
 app.post('/api/v1/voices/:id/preview',write,async r=>{const b=parse(z.object({consent:z.literal(true),expectedProviderId:uuid}).strict(),r.body);return {run:await previewVoice(r.user!.id,parse(runParams,r.params).id,b.expectedProviderId)}})
 app.post(project,write,async(r,reply)=>reply.code(201).send({run:await createVoice(r.user!.id,parse(projectParams,r.params).projectId,parse(uuid,r.headers['idempotency-key']),parse(voiceCreateSchema,r.body))}))
 app.get(project,read,async r=>{const q=parse(z.object({recapRunId:uuid.optional(),page:z.coerce.number().int().positive().default(1),pageSize:z.coerce.number().int().min(1).max(100).default(20)}).strict(),r.query);return listVoiceRuns(r.user!.id,parse(projectParams,r.params).projectId,q.recapRunId,q.page,q.pageSize)})
 app.get(path,read,async r=>({run:await getVoice(r.user!.id,parse(runParams,r.params).id)}))
 app.get(`${path}/progress`,read,async r=>({run:await getVoice(r.user!.id,parse(runParams,r.params).id)}))
 app.post(`${path}/cancel`,write,async r=>{parse(empty,r.body??{});return {run:await cancelVoice(r.user!.id,parse(runParams,r.params).id)}})
 app.post(`${path}/retry`,write,async r=>{parse(empty,r.body??{});return {run:await retryVoice(r.user!.id,parse(runParams,r.params).id)}})
 app.get(`${path}/versions`,read,async r=>listVoiceVersions(r.user!.id,parse(runParams,r.params).id))
 app.get(`${path}/timeline`,read,async r=>voiceTimeline(r.user!.id,parse(runParams,r.params).id,parse(versionQuery,r.query).version))
 app.get(`${path}/lines`,read,async r=>{const result=await voiceTimeline(r.user!.id,parse(runParams,r.params).id,parse(versionQuery,r.query).version);return {lines:result.version.placements,version:result.version.version}})
 app.post(`${path}/lines/:lineId/regenerate`,write,async r=>{const p=parse(lineParams,r.params),b=parse(z.object({expectedVersion:z.number().int().positive()}).strict(),r.body);return {run:await regenerateVoiceLine(r.user!.id,p.id,p.lineId,b.expectedVersion,parse(uuid,r.headers['idempotency-key']))}})
 app.get(`${path}/audio`,read,async r=>{const q=parse(z.object({version:z.coerce.number().int().positive().optional(),artifactId:uuid.optional()}).strict(),r.query);return voiceAudioAccess(r.user!.id,parse(runParams,r.params).id,q.version,q.artifactId)})
 app.get(`${path}/export`,read,async(r,reply)=>{const q=parse(z.object({version:z.coerce.number().int().positive().optional(),format:z.enum(['srt','vtt'])}).strict(),r.query),out=await voiceExport(r.user!.id,parse(runParams,r.params).id,q.format,q.version);return reply.header('content-type',q.format==='srt'?'application/x-subrip; charset=utf-8':'text/vtt; charset=utf-8').header('content-disposition',`attachment; filename="voice-${out.version}.${q.format}"`).send(out.body)})
}
