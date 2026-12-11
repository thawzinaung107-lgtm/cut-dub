import { randomUUID, createHash } from 'node:crypto'
import { readFile, mkdir } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer as createViteServer } from 'vite'
import { chromium } from '@playwright/test'
import { describe, it, expect } from 'vitest'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { pool, db } from '../../db/client.js'
import { buildServer } from '../../server/app.js'
import { hashToken } from '../../server/auth/crypto.js'
import { getObjectStorage } from '../../server/storage/index.js'
import { assertLocalTestStorage, getStorageConfig } from '../../server/storage/config.js'
import { mutate, createProject } from '../../server/projects/service.js'
import { processRender } from '../../server/render/worker.js'

describe('real browser composition and download',()=>{
  it('saves a timeline, previews frames, exports and downloads an actual MP4 on desktop and mobile',async()=>{
    if(process.env.NODE_ENV!=='test'||!new URL(process.env.DATABASE_URL!).pathname.endsWith('_test'))throw new Error('Isolated test database required')
    assertLocalTestStorage(getStorageConfig()!)
    await migrate(db,{migrationsFolder:'./migrations'})
    const owner=randomUUID(),token=randomUUID(),asset=randomUUID(),key=`final/${owner}/${asset}/${randomUUID()}`,storage=getObjectStorage()!
    await pool.query("INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,'fixture',now())",[owner,`browser-${owner}@example.test`])
    await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[owner,hashToken(token)])
    await pool.query("INSERT INTO user_preferences(user_id,locale,tour_version,tour_completed_at) VALUES($1,'en',1,now())",[owner])
    const created=await mutate(owner,randomUUID(),'a'.repeat(64),tx=>createProject(tx,owner,{title:'Phase 5 browser export',type:'video_editor'}))
    const projectId=(created.body as {project:{id:string}}).project.id
    await mkdir(resolve('var/phase5-evidence'),{recursive:true})
    const source=resolve('var/phase5-evidence/browser-source.mp4')
    await promisify(execFile)('/usr/bin/ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=30','-t','3','-c:v','libx264','-threads','2','-pix_fmt','yuv420p',source])
    const bytes=await readFile(source),checksum=createHash('md5').update(bytes).digest('base64')
    const stored=await storage.putGenerated!({key,source:createReadStream(source),size:bytes.length,mimeType:'video/mp4',checksum})
    await pool.query("INSERT INTO media_assets(id,owner_id,original_name,display_name,declared_mime,verified_mime,size,media_type,upload_status,validation_status,checksum,final_key,final_etag,duration,width,height) VALUES($1,$2,'source.mp4','Browser source','video/mp4','video/mp4',$3,'video','complete','pending_validation',$4,$5,$6,3,320,180)",[asset,owner,bytes.length,checksum,key,stored.etag])
    await pool.query('INSERT INTO project_media(project_id,asset_id) VALUES($1,$2)',[projectId,asset])
    const app=await buildServer(),apiOrigin=await app.listen({host:'127.0.0.1',port:0})
    const vite=await createViteServer({server:{host:'127.0.0.1',port:0,proxy:{'/api':apiOrigin,'/health':apiOrigin}}})
    await vite.listen();const address=vite.httpServer!.address();if(!address||typeof address==='string')throw new Error('No Vite port')
    const origin=`http://127.0.0.1:${address.port}`,browser=await chromium.launch({headless:true})
    try {
      const context=await browser.newContext({viewport:{width:1440,height:1000},acceptDownloads:true})
      await context.addCookies([{name:'capdub_session',value:token,url:origin},{name:'capdub_csrf',value:randomUUID(),url:origin}])
      const page=await context.newPage(),errors:string[]=[]
      page.on('pageerror',error=>errors.push(error.message))
      await page.goto(`${origin}/projects/${projectId}`)
      const tour=page.locator('.tour-dialog');if(await tour.isVisible()){await tour.getByRole('button',{name:'Skip tour',exact:true}).click()}
      const workspace=page.getByRole('region',{name:'Video composition & MP4 export'})
      await workspace.getByLabel('Add a source clip').selectOption(asset)
      await workspace.getByLabel('Duration in frames').fill('30')
      await workspace.getByRole('button',{name:'Save composition',exact:true}).click()
      await expect.poll(()=>workspace.getByText('Version 1',{exact:true}).count()).toBe(1)
      await workspace.getByLabel('Seek to frame').fill('15')
      await expect.poll(()=>workspace.locator('video').count()).toBeGreaterThan(0)
      await expect.poll(()=>workspace.locator('video').first().evaluate(v=>v.readyState)).toBeGreaterThanOrEqual(2)
      await workspace.getByRole('button',{name:'Export MP4',exact:true}).click()
      await expect.poll(async()=>Number((await pool.query('SELECT count(*) FROM render_jobs WHERE project_id=$1',[projectId])).rows[0].count)).toBe(1)
      const job=(await pool.query('SELECT id,generation FROM render_jobs WHERE project_id=$1',[projectId])).rows[0]
      await processRender(job)
      await expect.poll(()=>workspace.getByRole('button',{name:'Download MP4'}).count(),{timeout:15000}).toBe(1)
      const downloadEvent=page.waitForEvent('download');await workspace.getByRole('button',{name:'Download MP4'}).click()
      const download=await downloadEvent;expect(await download.failure()).toBeNull()
      await mkdir(resolve('var/phase5-evidence'),{recursive:true});await download.saveAs(resolve('var/phase5-evidence/browser-download.mp4'))
      for(const [name,width,height] of [['desktop',1440,900],['laptop',1280,720],['tablet',768,800],['mobile',390,844],['small-mobile',360,740]] as const){
        await page.setViewportSize({width,height})
        const seek=workspace.getByLabel('Seek to frame');await seek.scrollIntoViewIfNeeded();await seek.fill('20')
        const bounds=await seek.boundingBox(),nav=await page.locator('.bottom-navigation').boundingBox()
        expect(bounds).not.toBeNull();expect(bounds!.y).toBeGreaterThanOrEqual(0)
        expect(bounds!.y+bounds!.height).toBeLessThanOrEqual(nav?.y??height)
        await page.screenshot({path:resolve(`var/phase5-evidence/browser-${name}.png`)})
        await workspace.getByRole('button',{name:'Download MP4'}).scrollIntoViewIfNeeded()
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
      }
      await workspace.getByLabel('Duration in frames').fill('25')
      await page.getByRole('button',{name:'MM',exact:true}).click()
      expect(await page.locator('.render-workspace input[type=number]').nth(1).inputValue()).toBe('25')
      await page.getByRole('button',{name:'EN',exact:true}).click()
      await workspace.getByLabel('Duration in frames').fill('30')
      page.once('dialog',dialog=>dialog.accept())
      await page.reload();await expect.poll(()=>workspace.getByText('Version 1',{exact:true}).count()).toBe(1)
      expect(errors).toEqual([])
      await context.close()
    } finally {
      await browser.close();await vite.close();await app.close()
      const outputs=(await pool.query('SELECT object_key FROM render_outputs WHERE owner_id=$1',[owner])).rows
      for(const o of outputs)await storage.delete(o.object_key)
      await storage.delete(key);await pool.query('DELETE FROM render_outputs WHERE owner_id=$1',[owner]);await pool.query('DELETE FROM users WHERE id=$1',[owner]);await pool.end()
    }
  },180000)
})
