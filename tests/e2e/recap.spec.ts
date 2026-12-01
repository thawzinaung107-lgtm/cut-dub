import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from './fixtures'
import { pool } from '../../db/client.js'
import { hashPassword } from '../../server/auth/crypto.js'
import { translationFixture, removeTranslationFixture, type TranslationFixture } from '../translation/fixtures.js'
import { getTranslationConfig } from '../../server/translation/queue.js'
import { startTranslationWorker, type TranslationRuntime } from '../../server/translation/worker.js'
import { getRecapConfig } from '../../server/recap/queue.js'
import { startRecapWorker, type RecapRuntime } from '../../server/recap/worker.js'
import { RECAP_ERROR_CODES } from '../../shared/recap.js'
const en=JSON.parse(readFileSync(new URL('../../src/locales/en/recap.json',import.meta.url),'utf8'))
const my=JSON.parse(readFileSync(new URL('../../src/locales/my/recap.json',import.meta.url),'utf8'))
const translation=JSON.parse(readFileSync(new URL('../../src/locales/en/translation.json',import.meta.url),'utf8'))
const password='Phase4D-browser-test-only-password-42'
let owner:string,f:TranslationFixture,recapRuntime:RecapRuntime,translationRuntime:TranslationRuntime

test.beforeAll(async()=>{
 owner=randomUUID()
 await pool.query('INSERT INTO users(id,email,password_hash,email_verified_at) VALUES($1,$2,$3,now())',[owner,`recap-browser-${owner}@example.test`,await hashPassword(password)])
 await pool.query("INSERT INTO user_profiles(user_id,display_name) VALUES($1,'Recap browser tester')",[owner])
 await pool.query("INSERT INTO user_preferences(user_id,locale,tour_version,tour_completed_at) VALUES($1,'en',1,now())",[owner])
 await pool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE name='user'",[owner])
 f=await translationFixture(owner)
 await pool.query("UPDATE ai_models SET capabilities='{translation,recap}' WHERE id=$1",[f.modelId])
 await pool.query("INSERT INTO ai_capability_routes(purpose,capability,primary_model_id,enabled) VALUES('recap','recap',$1,true) ON CONFLICT(purpose) DO UPDATE SET primary_model_id=EXCLUDED.primary_model_id,enabled=true",[f.modelId])
 translationRuntime=await startTranslationWorker({...getTranslationConfig(),reconcileMs:100})
 recapRuntime=await startRecapWorker({...getRecapConfig(),reconcileMs:100})
})
test.afterAll(async()=>{
 await recapRuntime?.close();await translationRuntime?.close()
 if(owner){await pool.query('DELETE FROM recap_runs WHERE owner_id=$1',[owner]);await pool.query("DELETE FROM ai_capability_routes WHERE purpose='recap' AND primary_model_id IN (SELECT id FROM ai_models WHERE provider_id IN (SELECT id FROM ai_providers WHERE created_by=$1))",[owner]);await removeTranslationFixture(owner)}
 await pool.end()
})

test('recap from transcript and translation: immutable edits, grounding, export and EN/MY drafts',async({page},testInfo)=>{
 await page.goto('/sign-in');await page.locator('select').first().selectOption('en')
 await page.getByLabel('Email address').fill(`recap-browser-${owner}@example.test`)
 await page.getByLabel('Password').fill(password);await page.getByRole('button',{name:'Sign in',exact:true}).click()
 await expect(page.locator('.app-topbar')).toBeVisible();await page.goto(`/projects/${f.projectId}/transcript`)
 const panel=page.getByTestId('recap-panel'),rows=panel.locator('.recap-line')
 await expect(panel.getByTestId('recap-source-version')).toHaveValue(f.sourceVersionId)
 await panel.getByTestId('recap-target-language').selectOption('my')
 await panel.getByRole('button',{name:en.reviewProvider,exact:true}).click();await panel.locator('input[type=checkbox]').check()
 await panel.getByRole('button',{name:en.start,exact:true}).click();await expect(panel.getByTestId('recap-state')).toHaveText(en.state.completed)
 await expect(rows.first().locator('textarea')).toHaveValue(/MOCK_RECAP/)
 await expect(rows.first()).toContainText(en.grounding.source)
 const original=await rows.first().locator('textarea').inputValue(),edited='Synthetic human recap edit'
 await rows.first().locator('textarea').fill(edited)
 const locale=page.locator('.app-topbar .language-switch')
 await locale.getByRole('button',{name:'MM',exact:true}).click();await expect(panel.getByRole('heading',{name:my.title,exact:true})).toBeVisible()
 await expect(rows.first().locator('textarea')).toHaveValue(edited)
 await page.waitForTimeout(2200);await expect(rows.first().locator('textarea')).toHaveValue(edited)
 await rows.first().getByRole('button',{name:my.save,exact:true}).click()
 await expect(panel.getByRole('combobox',{name:my.revision,exact:true})).toHaveValue('2')
 await locale.getByRole('button',{name:'EN',exact:true}).click()
 const revision=panel.getByRole('combobox',{name:en.revision,exact:true})
 await revision.selectOption('1');await expect(rows.first().locator('textarea')).toHaveValue(original);await expect(rows.first().locator('textarea')).toHaveAttribute('readonly','')
 await revision.selectOption('2');await expect(rows.first().locator('textarea')).toHaveValue(edited)
 await panel.getByLabel(en.insert,{exact:true}).fill('Synthetic connective line')
 await panel.getByRole('button',{name:en.add,exact:true}).click();await expect(revision).toHaveValue('3')
 await expect(rows.last()).toContainText(en.grounding.connective)
 await rows.last().getByRole('button',{name:en.up,exact:true}).click();await expect(revision).toHaveValue('4')
 await expect(rows.nth((await rows.count())-2).locator('textarea')).toHaveValue('Synthetic connective line')
 await rows.nth((await rows.count())-2).getByRole('button',{name:en.delete,exact:true}).click();await expect(revision).toHaveValue('5')
 const [download]=await Promise.all([page.waitForEvent('download'),panel.getByRole('button',{name:en.download,exact:true}).click()])
 expect(download.suggestedFilename()).toMatch(/v5\.txt$/)
 const stream=await download.createReadStream(),chunks:Buffer[]=[];for await(const chunk of stream!)chunks.push(chunk as Buffer)
 expect(Buffer.concat(chunks).toString('utf8')).toContain(edited)
 await page.reload()
 await expect(panel.getByTestId('recap-state')).toHaveText(en.state.completed)
 await expect(revision).toHaveValue('5')
 await expect(rows.first().locator('textarea')).toHaveValue(edited)
 const tp=page.getByTestId('translation-panel')
 await tp.getByTestId('translation-source-language').selectOption('en')
 await tp.getByTestId('translation-target-language').selectOption('my')
 await tp.getByRole('button',{name:translation.reviewProvider,exact:true}).click();await tp.locator('input[type=checkbox]').check()
 await tp.getByRole('button',{name:translation.start,exact:true}).click();await expect(tp.getByTestId('translation-state')).toHaveText(translation.state.completed)
 await panel.getByTestId('recap-source-kind').selectOption('translation')
 await expect(panel.getByTestId('recap-source-version')).not.toHaveValue('')
 await panel.getByTestId('recap-target-language').selectOption('en')
 await panel.getByRole('button',{name:en.reviewProvider,exact:true}).click();await panel.locator('input[type=checkbox]').check()
 await panel.getByRole('button',{name:en.start,exact:true}).click();await expect(panel.getByTestId('recap-state')).toHaveText(en.state.completed)
 await expect(panel.getByRole('combobox',{name:en.run,exact:true}).locator('option:checked')).toContainText(en.kinds.translation)
 await expect(rows.first().locator('textarea')).toHaveValue(/MOCK_RECAP/)
 for(const code of RECAP_ERROR_CODES){expect(en.errors[code]).toBeTruthy();expect(my.errors[code]).toBeTruthy()}
 await panel.scrollIntoViewIfNeeded()
 await panel.screenshot({path:testInfo.outputPath('recap-en.png')})
 await locale.getByRole('button',{name:'MM',exact:true}).click();await expect(panel.getByTestId('recap-state')).toHaveText(my.state.completed)
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
 await panel.scrollIntoViewIfNeeded()
 await panel.screenshot({path:testInfo.outputPath('recap-my.png')})
})
