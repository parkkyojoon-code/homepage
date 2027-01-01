/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS entry point for the isolated regular build. */
/* Explicit operator commands. Never run migrations or contact Google at web startup. */
const {readFileSync}=require('node:fs')
const path=require('node:path')
const {withAutomationClient}=require('../.regular-build/lib/daechion/database.js')
const {googleSheetsApi}=require('../.regular-build/lib/daechion/google-sheets.js')
const {parseOffer}=require('../.regular-build/lib/regular/policy.js')
const {seedJanuary,rosterTargets,syncOne,requeueReview}=require('../.regular-build/lib/regular/worker.js')

async function run(args,env) {
  const [command, dbName, ...extra]=args
  if(!['migrate','migrate-billing','migrate-lms','migrate-discord','migrate-welcome','migrate-recovery','seed-january','set-offer','sync-one','recheck'].includes(command)||!dbName||extra.length!==(command==='recheck'?1:0))
    throw Error('INVALID_COMMAND')
  const sheets=['seed-january','sync-one'].includes(command)
  if(sheets && (env.REGULAR27_SHEETS_ENABLED!=='true'||!env.REGULAR27_SHEET_ID||
      env.REGULAR27_SHEET_ID===env.GOOGLE_SHEET_ID)) throw Error('SHEETS_DISABLED')
  return withAutomationClient(async db=>{
    const {rows:[info]}=await db.query('SELECT current_database() AS name')
    if(info.name!==dbName)throw Error('DATABASE_MISMATCH')
    if(command==='recheck')return requeueReview(db,extra[0])
    if(command.startsWith('migrate')){
      const updates={'migrate-billing':'002_billing.sql','migrate-lms':'003_lms.sql','migrate-discord':'004_discord.sql','migrate-welcome':'005_welcome.sql','migrate-recovery':'006_recovery.sql'}
      const files=command==='migrate'?['001_initial.sql',...Object.values(updates)]:[updates[command]]
      await db.query('BEGIN')
      try{
        for(const file of files)await db.query(readFileSync(path.resolve(__dirname,'../db/regular',file),'utf8'))
        await db.query('COMMIT')
      }catch(e){await db.query('ROLLBACK');throw e}
      return {schema:'regular27'}
    }
    if(command==='set-offer'){
      const offer=parseOffer(JSON.parse(env.REGULAR27_OFFER_JSON))
      if(offer.year!==2027||offer.productId==='operon-2027'||offer.webPublished!==undefined)
        throw Error('INVALID_OFFER')
      const updated=await db.query(`UPDATE regular27.intake SET offer=$1::jsonb WHERE singleton AND
          COALESCE(offer->>'revision','')=$2 AND $3<>$2 AND
          COALESCE(offer->>'productId','')<>'operon-2027' RETURNING singleton`,
        [JSON.stringify(offer),env.REGULAR27_PREVIOUS_REVISION||'',offer.revision])
      if(updated.rows.length!==1)throw Error('OFFER_CHANGED')
      return {saved:true}
    }
    const targets=rosterTargets(env.REGULAR27_SHEET_ID,env.REGULAR27_MONTH_GIDS)
    const api=googleSheetsApi(env.REGULAR27_GOOGLE_CREDENTIALS)
    if(command==='seed-january')return seedJanuary(db,api,targets['2027-01'])
    return {status:await syncOne(db,api,targets)}
  })
}
if(require.main===module)run(process.argv.slice(2),process.env)
  .then(r=>console.log(JSON.stringify(r)))
  .catch(e=>{
    const safe=['INVALID_COMMAND','SHEETS_DISABLED','DATABASE_MISMATCH','INVALID_OFFER','OFFER_CHANGED',
      'ROSTER_FILE_MISMATCH','INVALID_STUDENT_KEY','INVALID_ROSTER_TARGETS','INVALID_INITIAL_ROSTER','INITIAL_ROSTER_ALREADY_IMPORTED','REGULAR_ROSTER_READ_UNCONFIRMED']
    console.error(safe.includes(e.message)?e.message:'REGULAR_OPERATION_FAILED')
    process.exitCode=1
  })
