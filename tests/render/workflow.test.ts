import { randomUUID, createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { beforeAll, afterAll, describe, expect, it } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import type { FastifyInstance } from 'fastify'
import { pool, db } from '../../db/client.js'
import { hashToken } from '../../server/auth/crypto.js'
import { buildServer } from '../../server/app.js'
import { getObjectStorage, getStorageConfig } from '../../server/storage/index.js'
import { assertLocalTestStorage } from '../../server/storage/config.js'
import { createVoice } from '../../server/voice/service.js'
import { processVoiceRun } from '../../server/voice/worker.js'
import { voiceFixture, voiceBody, removeVoiceFixture, type VoiceFixture } from '../voice/fixtures.js'
import { processRender, recoverRenders, startRenderWorker } from '../../server/render/worker.js'
import { renderVideo } from '../../server/render/engine.js'
import { cleanupRenderOutputs } from '../../server/render/cleanup.js'
import { type CompositionDocument } from '../../shared/composition.js'

if (process.env.NODE_ENV!=='test'||!new URL(process.env.DATABASE_URL!).pathname.endsWith('_test')) throw new Error('Isolated _test database required')
const storageConfig=getStorageConfig();if(!storageConfig)throw new Error('Explicit test storage required');assertLocalTestStorage(storageConfig)
const exec=promisify(execFile),owner=randomUUID(),stranger=randomUUID(),token=randomUUID(),foreignToken=randomUUID(),csrf=randomUUID()
const readHeaders={cookie:`capdub_session=${token}; capdub_csrf=${csrf}`},writeHeaders={...readHeaders,'x-csrf-token':csrf},foreignHeaders={cookie:`capdub_session=${foreignToken}; capdub_csrf=${csrf}`,'x-csrf-token':csrf}
let app:FastifyInstance,f:VoiceFixture,doc:CompositionDocument,runId:string,sourceKey:string,sourcePath:string
const evidence=resolve('var/phase5-evidence'),storage=getObjectStorage()!
function request(method:'GET'|'POST'|'PUT',url:string,payload?:unknown,headers=readHeaders){return app.inject({method,url,payload:payload as never,headers,remoteAddress:`127.0.1.${Math.floor(Math.random()*200)+1}`})}
const projectPath=()=>`/api/v1/projects/${f.projectId}`
async function save(document:CompositionDocument,expectedRevision:number){return request('PUT',`${projectPath()}/composition`,{document,expectedRevision},writeHeaders)}
async function job(id:string){return (await pool.query('SELECT * FROM render_jobs WHERE id=$1',[id])).rows[0]}
async function newRender(document=doc){const current=(await request('GET',`${projectPath()}/composition`)).json().composition;const saved=await save(document,current?.revision??0);expect(saved.statusCode,saved.body).toBe(200);const r=await request('POST',`${projectPath()}/renders`,{revision:saved.json().composition.revision},writeHeaders);expect(r.statusCode,r.body).toBe(201);return r.json().render.id as string}
beforeAll(async()=>{
  await migrate(db,{migrationsFolder:'./migrations'});await mkdir(evidence,{recursive:true})
  for(const [id,t] of [[owner,token],[stranger,foreignToken]]){await pool.query("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,'fixture',now())",[id,`render-${id}@example.test`]);await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[id,hashToken(t)])}
  f=await voiceFixture(owner,1)
  const voice=await createVoice(owner,f.projectId,randomUUID(),voiceBody(f))
  for(let i=0;i<10;i++){const r=(await pool.query('SELECT * FROM voice_runs WHERE id=$1',[voice.id])).rows[0];if(r.state==='completed')break;await processVoiceRun({runId:r.id,generation:r.dispatch_generation})}
  const v=(await pool.query('SELECT * FROM voice_versions WHERE run_id=$1',[voice.id])).rows[0];expect(v).toBeTruthy()
  sourcePath=resolve(evidence,'source.mp4')
  await exec('/usr/bin/ffmpeg',['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=30','-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','3','-c:v','libx264','-threads','2','-pix_fmt','yuv420p','-c:a','aac',sourcePath])
  const bytes=await readFile(sourcePath),checksum=createHash('md5').update(bytes).digest('base64');sourceKey=`final/${owner}/${f.assetId}/${randomUUID()}`
  const object=await storage.putGenerated!({key:sourceKey,source:createReadStream(sourcePath),size:bytes.length,mimeType:'video/mp4',checksum})
  await pool.query('UPDATE media_assets SET duration=3,width=320,height=180,verified_mime=$2,final_key=$3,final_etag=$4,size=$5,checksum=$6 WHERE id=$1',[f.assetId,'video/mp4',sourceKey,object.etag,bytes.length,checksum])
  const duration=90
  doc={schemaVersion:1,engineVersion:'phase5-v1',fps:30,width:1280,height:720,durationInFrames:duration,clips:[{id:randomUUID(),assetId:f.assetId,sourceStartFrame:0,startFrame:0,durationInFrames:duration,fit:'contain'}],voice:{runId:voice.id,version:1},originalVolume:0,voiceVolume:1,captions:{enabled:true,cues:[{id:randomUUID(),startFrame:0,endFrame:duration,text:'မင်္ဂလာပါ · Hello 123'}]},output:{format:'mp4',codec:'h264',audioCodec:'aac'}}
  app=await buildServer()
},60000)
afterAll(async()=>{
  await app?.close()
  if(f){for(const r of(await pool.query('SELECT object_key FROM render_jobs WHERE owner_id=$1 AND object_key IS NOT NULL',[owner])).rows)await storage.delete(r.object_key);await storage.delete(sourceKey);await removeVoiceFixture(owner)}
  await pool.query('DELETE FROM render_outputs WHERE owner_id=ANY($1::uuid[])',[[owner,stranger]])
  await pool.query('DELETE FROM users WHERE id=ANY($1::uuid[])',[[owner,stranger]]);await pool.end()
},60000)
describe('composition → real Remotion MP4 → private artifact',()=>{
  it('enforces auth, CSRF, ownership, source bounds and revision conflicts',async()=>{
    expect((await request('GET',`${projectPath()}/composition`,undefined,{})).statusCode).toBe(401)
    expect((await request('PUT',`${projectPath()}/composition`,{expectedRevision:0,document:doc})).statusCode).toBe(403)
    expect((await request('GET',`${projectPath()}/composition`,undefined,foreignHeaders)).statusCode).toBe(404)
    expect((await save({...doc,clips:[{...doc.clips[0],assetId:randomUUID()}]},0)).statusCode).toBe(409)
    expect((await save({...doc,clips:[{...doc.clips[0],sourceStartFrame:1}]},0)).json().error).toBe('RENDER_CLIP_OVERFLOW')
    expect((await save({...doc,captions:{...doc.captions,cues:[{...doc.captions.cues[0],endFrame:100}]}},0)).statusCode).toBe(400)
    const saved=await save(doc,0);expect(saved.statusCode,saved.body).toBe(200)
    expect((await save(doc,0)).json().error).toBe('COMPOSITION_CONFLICT')
    expect((await request('GET',`${projectPath()}/composition`)).json().composition.document).toEqual(doc)
  })
  it('pins render snapshots, deduplicates requests and renders H264/AAC with Burmese captions',async()=>{
    const start=await request('POST',`${projectPath()}/renders`,{revision:1},writeHeaders);expect(start.statusCode,start.body).toBe(201);runId=start.json().render.id
    expect((await request('POST',`${projectPath()}/renders`,{revision:1},writeHeaders)).json().render.id).toBe(runId)
    expect((await request('GET',`/api/v1/renders/${runId}/download`)).statusCode).toBe(409)
    const preview=await request('GET',`${projectPath()}/composition/preview`);expect(preview.statusCode,preview.body).toBe(200);expect(preview.json().document).toEqual(doc)
    expect(preview.json().urls[f.assetId]).toContain('X-Amz-Signature=')
    await save({...doc,originalVolume:.5},1)
    await processRender({id:runId,generation:1})
    const result=await job(runId);expect(result.state,JSON.stringify(result)).toBe('completed');expect(result.snapshot.document.originalVolume).toBe(0)
    expect(result.manifest).toMatchObject({width:1280,height:720,fps:30,frames:90,videoCodec:'h264',audioCodec:'aac'})
    const download=await request('GET',`/api/v1/renders/${runId}/download`);expect(download.statusCode).toBe(200)
    const media=await fetch(download.json().url);expect(media.status).toBe(200);const bytes=Buffer.from(await media.arrayBuffer());expect(bytes.length).toBe(result.manifest.size)
    expect(createHash('md5').update(bytes).digest('base64')).toBe(result.manifest.checksum)
    await writeFile(resolve(evidence,'landscape-captioned.mp4'),bytes);await writeFile(resolve(evidence,'landscape-manifest.json'),JSON.stringify(result.manifest,null,2))
    await exec('/usr/bin/ffmpeg',['-v','error','-y','-i',resolve(evidence,'landscape-captioned.mp4'),'-ss','1','-frames:v','1',resolve(evidence,'caption-frame.png')])
    await processRender({id:runId,generation:1});expect((await pool.query('SELECT * FROM render_attempts WHERE job_id=$1',[runId])).rowCount).toBe(1)
    const dto=(await request('GET',`/api/v1/renders/${runId}`)).body;expect(dto).not.toMatch(/object_key|lease_token|snapshot|final\//)
  },180000)
  it('protects artifacts and mutations from another account',async()=>{
    for(const suffix of ['','/download'])expect((await request('GET',`/api/v1/renders/${runId}${suffix}`,undefined,foreignHeaders)).statusCode).toBe(404)
    for(const action of ['cancel','retry'])expect((await request('POST',`/api/v1/renders/${runId}/${action}`,{},foreignHeaders)).statusCode).toBe(404)
    expect((await request('GET',`${projectPath()}/renders`,undefined,foreignHeaders)).statusCode).toBe(404)
  })
  it('cancels queued exports, safely retries failures and recovers expired leases',async()=>{
    const id=await newRender();expect((await request('POST',`/api/v1/renders/${id}/cancel`,{},writeHeaders)).json().render.state).toBe('cancelled')
    await processRender({id,generation:1});expect((await job(id)).attempt_count).toBe(0)
    await request('POST',`/api/v1/renders/${id}/retry`,{},writeHeaders)
    const failing=async()=>{throw new Error('Storage offline')};await processRender({id,generation:2},failing);expect((await job(id)).state).toBe('failed')
    await request('POST',`/api/v1/renders/${id}/retry`,{},writeHeaders)
    const lease=randomUUID();await pool.query("UPDATE render_jobs SET state='rendering',lease_token=$2,lease_expires_at=now()-interval '1 second' WHERE id=$1",[id,lease])
    expect(await recoverRenders()).toBe(1);const recovered=await job(id);expect(recovered.state).toBe('queued');expect(recovered.generation).toBe(4)
    await request('POST',`/api/v1/renders/${id}/cancel`,{},writeHeaders)
  })
  it('renders reordered portrait clips without source audio through the durable Redis queue',async()=>{
    const silent=resolve(evidence,'silent.mp4');await exec('/usr/bin/ffmpeg',['-v','error','-y','-i',sourcePath,'-an','-c:v','copy',silent])
    const bytes=await readFile(silent),checksum=createHash('md5').update(bytes).digest('base64'),key=`final/${owner}/${f.assetId}/${randomUUID()}`
    const object=await storage.putGenerated!({key,source:createReadStream(silent),size:bytes.length,mimeType:'video/mp4',checksum})
    await pool.query('UPDATE media_assets SET final_key=$2,final_etag=$3,size=$4,checksum=$5 WHERE id=$1',[f.assetId,key,object.etag,bytes.length,checksum])
    const portrait:CompositionDocument={...doc,width:720,height:1280,voice:null,captions:{enabled:false,cues:[]},originalVolume:1,durationInFrames:30,clips:[{...doc.clips[0],sourceStartFrame:45,startFrame:0,durationInFrames:15,fit:'cover'},{...doc.clips[0],id:randomUUID(),sourceStartFrame:0,startFrame:15,durationInFrames:15,fit:'cover'}]}
    const id=await newRender(portrait),runtime=await startRenderWorker()
    try {
      const terminal=Promise.withResolvers<void>();const timer=setInterval(()=>void job(id).then(r=>{if(['completed','failed'].includes(r.state)){clearInterval(timer);terminal.resolve()}}).catch(terminal.reject),250)
      try{await terminal.promise}finally{clearInterval(timer)}
      const r=await job(id);expect(r.state,JSON.stringify(r)).toBe('completed');expect(r.manifest).toMatchObject({width:720,height:1280,frames:30,audioCodec:'aac'})
      const signed=await request('GET',`/api/v1/renders/${id}/download`);await writeFile(resolve(evidence,'portrait-silent-source.mp4'),Buffer.from(await(await fetch(signed.json().url)).arrayBuffer()));await writeFile(resolve(evidence,'portrait-manifest.json'),JSON.stringify(r.manifest,null,2))
    }finally{await runtime.close();await storage.delete(key)}
  },180000)
  it('detects changed immutable source objects before rendering',async()=>{
    const id=await newRender({...doc,voice:null,captions:{enabled:false,cues:[]},durationInFrames:30,clips:[{...doc.clips[0],durationInFrames:30}]})
    await processRender({id,generation:1},renderVideo)
    const r=await job(id);expect(r.state).toBe('failed');expect(r.error_code).toBe('RENDER_SOURCE_CHANGED')
  },60000)
  it('renders both 1080p presets with exact trim/order and original audio',async()=>{
    const object=await storage.head(sourceKey)
    await pool.query('UPDATE media_assets SET final_key=$2,final_etag=$3,size=$4,checksum=$5 WHERE id=$1',[f.assetId,sourceKey,object!.etag,object!.size,object!.checksum])
    for(const [width,height] of [[1920,1080],[1080,1920]] as const){
      const document:CompositionDocument={...doc,width,height,voice:null,originalVolume:1,captions:{enabled:false,cues:[]},durationInFrames:12,clips:[{...doc.clips[0],sourceStartFrame:45,durationInFrames:6},{...doc.clips[0],id:randomUUID(),sourceStartFrame:0,startFrame:6,durationInFrames:6}]}
      const id=await newRender(document);await processRender({id,generation:1})
      const result=await job(id);expect(result.state,JSON.stringify(result)).toBe('completed')
      expect(result.manifest).toMatchObject({width,height,frames:12,videoCodec:'h264',audioCodec:'aac'})
      const signed=await request('GET',`/api/v1/renders/${id}/download`),path=resolve(evidence,`export-${width}x${height}.mp4`)
      await writeFile(path,Buffer.from(await(await fetch(signed.json().url)).arrayBuffer()))
      await writeFile(resolve(evidence,`manifest-${width}x${height}.json`),JSON.stringify(result.manifest,null,2))
      // Decode the two rendered segments and compare to the selected source frames.
      for(const [outputFrame,sourceFrame] of [[2,47],[8,2]]){
        const {stdout:actual}=await exec('/usr/bin/ffmpeg',['-v','error','-i',path,'-vf',`select=eq(n\\,${outputFrame}),${width<height?'crop=1080:608:0:656,':''}scale=320:180`,'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{encoding:'buffer',maxBuffer:1024*1024})
        const {stdout:expected}=await exec('/usr/bin/ffmpeg',['-v','error','-i',sourcePath,'-vf',`select=eq(n\\,${sourceFrame})`,'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{encoding:'buffer',maxBuffer:1024*1024})
        expect(actual.length).toBe(expected.length)
        let error=0;for(let i=0;i<actual.length;i++)error+=Math.abs(actual[i]-expected[i]);expect(error/actual.length).toBeLessThan(20)
      }
      const {stdout:pcm}=await exec('/usr/bin/ffmpeg',['-v','error','-i',path,'-vn','-ac','1','-ar','8000','-f','s16le','pipe:1'],{encoding:'buffer',maxBuffer:1024*1024})
      let energy=0;for(let i=0;i<pcm.length;i+=2)energy+=pcm.readInt16LE(i)**2
      expect(Math.sqrt(energy/(pcm.length/2))).toBeGreaterThan(500)
    }
    expect((await readdir(resolve(process.env.RENDER_WORKSPACE_ROOT??'var/render-work'))).filter(n=>n.startsWith('job-'))).toEqual([])
  },180000)
  it('keeps saved source snapshots stable when current media metadata changes',async()=>{
    const previous=(await request('GET',`${projectPath()}/composition`)).json().composition
    const current=(await save(previous.document,previous.revision)).json().composition
    const snapshot=(await pool.query('SELECT snapshot FROM composition_revisions WHERE project_id=$1 AND revision=$2',[f.projectId,current.revision])).rows[0].snapshot
    await pool.query('UPDATE media_assets SET final_etag=$2 WHERE id=$1',[f.assetId,'"replacement"'])
    const preview=await request('GET',`${projectPath()}/composition/preview?revision=${current.revision}`)
    expect(preview.statusCode,preview.body).toBe(200)
    const id=(await request('POST',`${projectPath()}/renders`,{revision:current.revision},writeHeaders)).json().render.id
    expect((await job(id)).snapshot.assets).toEqual(snapshot.assets)
    await request('POST',`/api/v1/renders/${id}/cancel`,{},writeHeaders)
    await pool.query('UPDATE media_assets SET final_etag=$2 WHERE id=$1',[f.assetId,snapshot.assets[0].etag])
  })
  it('serializes owner admission and prevents retry while another export is active',async()=>{
    const first=await newRender({...doc,voice:null})
    const previous=(await request('GET',`${projectPath()}/composition`)).json().composition
    const saved=(await save({...doc,voice:null},previous.revision)).json().composition
    expect((await request('POST',`${projectPath()}/renders`,{revision:saved.revision},writeHeaders)).json().error).toBe('RENDER_BUSY')
    await request('POST',`/api/v1/renders/${first}/cancel`,{},writeHeaders)
    const starts=await Promise.all([1,2].map(()=>request('POST',`${projectPath()}/renders`,{revision:saved.revision},writeHeaders)))
    expect(starts.map(r=>r.statusCode)).toEqual([201,201]);expect(starts[0].json().render.id).toBe(starts[1].json().render.id)
    expect((await request('POST',`/api/v1/renders/${first}/retry`,{},writeHeaders)).json().error).toBe('RENDER_BUSY')
    await request('POST',`/api/v1/renders/${starts[0].json().render.id}/cancel`,{},writeHeaders)
  })
  it('bounds failed attempts and refuses a fourth retry',async()=>{
    const id=await newRender({...doc,voice:null})
    for(let generation=1;generation<=3;generation++){
      await processRender({id,generation},async()=>{throw new Error('Injected encoder failure')})
      expect((await job(id)).attempt_count).toBe(generation)
      const retry=await request('POST',`/api/v1/renders/${id}/retry`,{},writeHeaders)
      expect(retry.statusCode).toBe(generation<3?200:409)
    }
  })
  it('fences an interrupted attempt and cleans its unpublished output',async()=>{
    const id=await newRender({...doc,voice:null}), entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>()
    const running=processRender({id,generation:1},async(_snapshot,jobId,attempt)=>{
      entered.resolve();await release.promise
      return {key:`final/renders/${jobId}/${attempt}`,manifest:{size:100}}
    })
    await entered.promise
    await pool.query("UPDATE render_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",[id])
    await recoverRenders();release.resolve();await running
    expect((await job(id)).state).toBe('queued');expect((await job(id)).generation).toBe(2)
    expect((await pool.query('SELECT accounted FROM render_outputs WHERE job_id=$1',[id])).rows[0].accounted).toBe(false)
    await request('POST',`/api/v1/renders/${id}/cancel`,{},writeHeaders)
  })
  it('honors cancellation of an active attempt and never publishes the result',async()=>{
    const id=await newRender({...doc,voice:null}), entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>()
    const running=processRender({id,generation:1},async(_snapshot,jobId,attempt)=>{entered.resolve();await release.promise;return {key:`final/renders/${jobId}/${attempt}`,manifest:{size:100}}})
    await entered.promise
    expect((await request('POST',`/api/v1/renders/${id}/cancel`,{},writeHeaders)).statusCode).toBe(200)
    release.resolve();await running
    expect((await job(id)).state).toBe('cancelled');expect((await job(id)).object_key).toBeNull()
  })
  it('rejects over-quota publication and releases abandoned output records',async()=>{
    const id=await newRender({...doc,voice:null})
    const before=(await pool.query('SELECT used_bytes FROM media_accounts WHERE owner_id=$1',[owner])).rows[0].used_bytes
    await pool.query('UPDATE media_accounts SET quota_bytes=used_bytes+reserved_bytes WHERE owner_id=$1',[owner])
    await processRender({id,generation:1},async(_snapshot,jobId,attempt)=>({key:`final/renders/${jobId}/${attempt}`,manifest:{size:100}}))
    expect((await job(id)).error_code).toBe('RENDER_QUOTA_EXCEEDED')
    expect((await pool.query('SELECT used_bytes FROM media_accounts WHERE owner_id=$1',[owner])).rows[0].used_bytes).toBe(before)
    await pool.query("UPDATE render_outputs SET created_at=now()-interval '3 minutes' WHERE owner_id=$1",[owner])
    expect(await cleanupRenderOutputs()).toBeGreaterThan(0)
    expect((await pool.query('SELECT 1 FROM render_outputs WHERE job_id=$1',[id])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM render_outputs WHERE job_id=$1',[runId])).rowCount).toBe(1)
  })
  it('preserves trash exports for restore and frees quota for orphaned output records',async()=>{
    const before=Number((await pool.query('SELECT used_bytes FROM media_accounts WHERE owner_id=$1',[owner])).rows[0].used_bytes)
    const charged=Number((await pool.query('SELECT sum(size_bytes) AS total FROM render_outputs WHERE owner_id=$1 AND accounted',[owner])).rows[0].total)
    const key=(await job(runId)).object_key
    await pool.query('UPDATE projects SET deleted_at=now() WHERE id=$1',[f.projectId])
    await cleanupRenderOutputs();expect(await storage.head(key)).not.toBeNull()
    expect((await request('GET',`/api/v1/renders/${runId}/download`)).statusCode).toBe(404)
    await pool.query('UPDATE projects SET deleted_at=NULL WHERE id=$1',[f.projectId])
    expect((await request('GET',`/api/v1/renders/${runId}/download`)).statusCode).toBe(200)
    // The same render-job cascade occurs on permanent project removal; older processing fixtures restrict direct project deletion.
    await pool.query('DELETE FROM render_jobs WHERE project_id=$1',[f.projectId])
    await cleanupRenderOutputs();expect(await storage.head(key)).toBeNull()
    expect(Number((await pool.query('SELECT used_bytes FROM media_accounts WHERE owner_id=$1',[owner])).rows[0].used_bytes)).toBe(before-charged)
    expect((await pool.query('SELECT 1 FROM render_outputs WHERE owner_id=$1',[owner])).rowCount).toBe(0)
  })
})
