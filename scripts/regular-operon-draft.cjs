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

// Before the web administrator is deployed, allow only the initial draft or
// one additional campus. A stale snapshot must not overwrite another edit.
async function writePrivateDraft(db,input,config,rosterFile,append) {
  const expected=operonSettings(input.settings)
  const settings=append ? operonSettings({...expected,classes:[...expected.classes,input.campus]}) : expected
  const catalog=catalogSchema.parse(input.catalog)
  const discord=discordSettings(config)
  const [lecture]=catalog.lectures
  if(append && expected.classes.some(c=>c.campus===settings.classes.at(-1).campus))
    throw Error('DRAFT_CAMPUS_EXISTS')
  if(!rosterFile || !isDeepStrictEqual(settings.offlineLectureIds,[settings.lectureId]) ||
    !canSelectLessons(lecture.lessons,false))throw Error('INVALID_DRAFT')
  const offer=makeOperon(settings,catalog,false)
  if(!offer.sections.every(c=>discordClassKey(discord,c,c.classId,classLabel(c))))
    throw Error('DRAFT_MAPPING')
  return automationTransaction(db,async()=>{
    await db.query("SET LOCAL lock_timeout='5s'")
    const ready=await db.query(`SELECT singleton FROM regular27.intake WHERE singleton
      AND roster_imported_at IS NOT NULL AND roster_file=$1 AND (offer IS NOT NULL)=$2 FOR UPDATE`,[rosterFile,append])
    if(ready.rows.length!==1)throw Error('DRAFT_NOT_EMPTY_OR_NOT_READY')
    let revision=null
    if(append){
      const {current}=await readOperon(db)
      if(!current || current.offer.webPublished!==false || current.tenantId!==catalog.tenantId ||
         !isDeepStrictEqual(current.settings,expected))throw Error('DRAFT_MISMATCH')
      revision=current.offer.revision
    }
    await saveOperon(db,revision,offer,false)
    const {current}=await readOperon(db)
    if(!current || current.offer.webPublished!==false || current.offer.revision!==offer.revision ||
       current.tenantId!==catalog.tenantId || !isDeepStrictEqual(current.settings,settings))
      throw Error('DRAFT_MISMATCH')
    return {scope:append?'regular27-campus':'regular27-draft',published:false,...summary(current.settings)}
  })
}

function saveInitialDraft(db,input,config,rosterFile) {
  return writePrivateDraft(db,input,config,rosterFile,false)
}
function addDraftCampus(db,input,config,rosterFile) {
  return writePrivateDraft(db,input,config,rosterFile,true)
}

// The operator obtains only the selected course through the homepage's
// authenticated read-only catalog. No LMS credentials are copied to this job.
function readDraft(raw,file) {
  const input=JSON.parse(raw)
  if(input?.action==='add-campus' ? !input.campus : input?.action!==undefined || input?.campus!==undefined)
    throw Error('INVALID_DRAFT')
  const now=Date.now()
  if(!file || input.file!==file || !Number.isSafeInteger(input.until) ||
    input.until<=now || input.until>now+1800000)throw Error('DRAFT_EXPIRED')
  return input
}
module.exports={saveInitialDraft,addDraftCampus,readDraft,summary}
