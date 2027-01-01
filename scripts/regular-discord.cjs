/* eslint-disable @typescript-eslint/no-require-imports -- Dedicated Node entrypoint. */
const { setTimeout: sleep }=require('node:timers/promises')
const { z }=require('zod')
const { withAutomationClient }=require('../.regular-build/lib/daechion/database.js')
const { discordSettings,runNextDiscord }=require('../.regular-build/lib/regular/discord-worker.js')
const { discordBot }=require('../.regular-build/lib/regular/discord-rest.js')
const { requireRoster }=require('../.regular-build/lib/regular/discord-store.js')

function argumentsFor(args,env) {
  const [command,dbName,studentKey,registrationId,discordId]=args
  if (!['check','one','worker'].includes(command) || args.length!==(command==='one'?5:2) ||
      !dbName || dbName!==env.REGULAR27_DATABASE_NAME || !env.REGULAR27_SHEET_ID)
    throw Error('INVALID_COMMAND')
  if (command!=='check' && env.REGULAR27_DISCORD_BOT_ENABLED!=='true') throw Error('BOT_DISABLED')
  const from=env.REGULAR27_DISCORD_FROM
  if (command==='worker' && (env.REGULAR27_DISCORD_LOOP_ENABLED!=='true' ||
      !z.iso.datetime({offset:true}).safeParse(from).success)) throw Error('LOOP_DISABLED')
  if (command==='one' && (!/^R27-\d{3,10}$/.test(studentKey) || !z.uuidv4().safeParse(registrationId).success ||
      !/^[1-9]\d{16,19}$/.test(discordId))) throw Error('INVALID_COMMAND')
  return {command,dbName,scope:command==='one'?{registrationId,studentKey,discordId}:{from}}
}

// No bot gateway, chat listener, Sheets writer, payment credentials or OAuth
// client secret. Only confirmed Discord IDs can enter the queue.
async function run(args,env,deps={}) {
  const {command,dbName,scope}=argumentsFor(args,env)
  const config=discordSettings(JSON.parse(env.REGULAR27_DISCORD_CONFIG || '{}'))
  const token=env.REGULAR27_DISCORD_BOT_TOKEN
  if (!token || /\s/.test(token)) throw Error('INVALID_BOT_CONFIG')
  const checked=fn=>(deps.withClient ?? withAutomationClient)(async db=>{
    if ((await db.query('SELECT current_database() AS name')).rows[0]?.name!==dbName)
      throw Error('DATABASE_MISMATCH')
    await requireRoster(db,env.REGULAR27_SHEET_ID)
    return fn(db)
  })
  if (command==='check') return checked(async db=>{
    await db.query('SELECT registration_id,discord_id,room_id FROM regular27.discord_links LIMIT 0')
    await db.query('SELECT registration_id FROM regular27.discord_eligible LIMIT 0')
    const {rows:[row]}=await db.query('SELECT offer FROM regular27.intake WHERE singleton')
    const classes=(row?.offer?.sections ?? []).filter(c=>c.enabled).map(c=>{
      const label=c.mode==='online'?'온라인':c.campus+' · '+c.schedule
      return {classId:c.classId,label,mapped:Object.hasOwn(config.classes,c.classId) &&
        config.classes[c.classId].label===label}
    })
    return {schema:'regular27',classes,configured:classes.length>0 && classes.every(c=>c.mapped)}
  })
  const make=deps.makeProvider ?? (cfg=>discordBot(cfg,token))
  const once=()=>checked(db=>deps.signal?.aborted ? 'empty' : runNextDiscord(db,config,make,scope))
  if (command==='one') return {discord:await once()}
  let backoff=5000
  while (!deps.signal?.aborted) {
    let delay
    try {
      const status=await once()
      if (status!=='empty') console.log(JSON.stringify({discord:status}))
      delay=status==='empty'||status==='stale' ? 4000 : 1000
      backoff=5000
    } catch {
      console.error('REGULAR_DISCORD_STEP_FAILED')
      delay=backoff
      backoff=Math.min(60000,backoff*2)
    }
    if (deps.signal?.aborted) break
    try {await (deps.pause ?? sleep)(delay,undefined,{signal:deps.signal})}
    catch (e) {if (!deps.signal?.aborted) throw e}
  }
  return {stopped:true}
}

module.exports={run}
if (require.main===module) {
  const controller=new AbortController()
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>controller.abort())
  run(process.argv.slice(2),process.env,{signal:controller.signal})
    .then(result=>console.log(JSON.stringify(result)))
    .catch(error=>{
      const safe=['INVALID_COMMAND','BOT_DISABLED','LOOP_DISABLED','INVALID_BOT_CONFIG','DATABASE_MISMATCH']
      console.error(safe.includes(error?.message)?error.message:'REGULAR_DISCORD_FAILED')
      process.exitCode=1
    })
}
