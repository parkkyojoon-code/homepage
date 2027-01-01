/* eslint-disable @typescript-eslint/no-require-imports -- One-time, private Railway setup. */
'use strict'
const {isDeepStrictEqual}=require('node:util')
const {z}=require('zod')
const {automationTransaction}=require('../.regular-build/lib/daechion/automation-store.js')
const {classLabel,makeOperon,operonSettings,readOperon,saveOperon}=require('../.regular-build/lib/regular/operon.js')
const {canSelectLessons}=require('../.regular-build/lib/regular/lms-store.js')
const {discordClassKey,discordSettings}=require('../.regular-build/lib/regular/discord-worker.js')

const id=z.string().regex(/^[1-9]\d*$/).refine(n=>Number.isSafeInteger(Number(n)))
const catalogSchema=z.strictObject({
  tenantId:z.string().min(1).max(100),
  lectures:z.array(z.strictObject({
    id,name:z.string().min(1),opened:z.literal(true),
    lessons:z.array(z.strictObject({id,name:z.string().min(1)})).min(1).max(20),
  })).length(1),
})

function summary(settings) {
  return {
    lectureId:settings.lectureId,lessonId:settings.lessonId,
    onlineTotal:settings.onlineTuition+settings.textbookFee,
    offlineTotal:settings.offlineTuition+settings.textbookFee,
    offlineClasses:settings.classes.length,
  }
}

// Bootstrap one private listing before the web admin is deployed. Use the same
// validator, revision check and storage as the administrator. No student reads.
async function saveInitialDraft(db,input,config,rosterFile) {
  const settings=operonSettings(input.settings)
  const catalog=catalogSchema.parse(input.catalog)
  const discord=discordSettings(config)
  const [lecture]=catalog.lectures
  if(!rosterFile || !isDeepStrictEqual(settings.offlineLectureIds,[settings.lectureId]) ||
    !canSelectLessons(lecture.lessons,false))throw Error('INVALID_DRAFT')
  const offer=makeOperon(settings,catalog,false)
  if(!offer.sections.every(c=>discordClassKey(discord,c,c.classId,classLabel(c))))
    throw Error('DRAFT_MAPPING')
  return automationTransaction(db,async()=>{
    await db.query("SET LOCAL lock_timeout='5s'")
    const ready=await db.query(`SELECT singleton FROM regular27.intake WHERE singleton
      AND roster_imported_at IS NOT NULL AND roster_file=$1 AND offer IS NULL FOR UPDATE`,[rosterFile])
    if(ready.rows.length!==1)throw Error('DRAFT_NOT_EMPTY_OR_NOT_READY')
    await saveOperon(db,null,offer,false)
    const {current}=await readOperon(db)
    if(!current || current.offer.webPublished!==false || current.offer.revision!==offer.revision ||
       current.tenantId!==catalog.tenantId || !isDeepStrictEqual(current.settings,settings))
      throw Error('DRAFT_MISMATCH')
    return {scope:'regular27-draft',published:false,...summary(current.settings)}
  })
}

// The operator obtains only the selected course through the homepage's
// authenticated read-only catalog. No LMS credentials are copied to this job.
function readDraft(raw,file) {
  const input=JSON.parse(raw)
  const now=Date.now()
  if(!file || input.file!==file || !Number.isSafeInteger(input.until) ||
    input.until<=now || input.until>now+1800000)throw Error('DRAFT_EXPIRED')
  return input
}
module.exports={saveInitialDraft,readDraft,summary}
