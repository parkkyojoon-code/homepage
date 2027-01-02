/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS entry for the standalone worker. */
const { setTimeout: pause } = require('node:timers/promises')
const { z } = require('zod')
const { withAutomationClient } = require('../.regular-build/lib/daechion/database.js')
const { daechionClient } = require('../.regular-build/lib/daechion/client.js')
const { payssamBillingProvider } = require('../.regular-build/lib/daechion/payssam.js')
const { browserAccessProvider } = require('../workers/daechion/browser/provider.cjs')
const { browserSessionStore } = require('../workers/daechion/browser/session-store.cjs')

const restart = 'REGULAR_LMS_BROWSER_RESTART_REQUIRED'
const fatal = value => value?.browserTerminationUnconfirmed === true ||
  value?.browserRestartRequired === true || value?.message === restart
const safe = new Set(['INVALID_COMMAND','LOOP_DISABLED','LMS_DISABLED','START_TIME_REQUIRED',
  'INVALID_BILLING_CALLBACK','BILLING_PROVIDER_NOT_CONFIGURED','LMS_CONFIGURATION_REQUIRED',
  'CONTENT_BROWSER_DISABLED','CONTENT_BROWSER_AUTH_REQUIRED','DATABASE_MISMATCH','REGULAR_NOT_READY',
  'ROSTER_FILE_MISMATCH','DAECHION_DATABASE_NOT_CONFIGURED','REGULAR_LMS_CLAIM_SOURCES_REQUIRED',restart])

function settings(args, env) {
  const [command, dbName, studentKey, registrationId] = args.length === 1 && args[0] === 'check'
    ? ['check',env.REGULAR27_DATABASE_NAME] : args
  if (!['check','check-one','one','worker'].includes(command) || !dbName?.trim() ||
      (command === 'one' || command === 'check-one' ? args.length !== 4 || !/^R27-\d{3,10}$/.test(studentKey) ||
        !z.uuidv4().safeParse(registrationId).success : args.length > 2)) throw Error('INVALID_COMMAND')
  if (command !== 'check' && env.REGULAR27_LMS_ENABLED !== 'true') throw Error('LMS_DISABLED')
  const from = env.REGULAR27_LMS_FROM
  if (command === 'worker') {
    if (env.REGULAR27_LMS_LOOP_ENABLED !== 'true') throw Error('LOOP_DISABLED')
    if (!z.iso.datetime({offset:true}).safeParse(from).success || !Number.isFinite(Date.parse(from)))
      throw Error('START_TIME_REQUIRED')
  }
  const tenantId = env.DAECHION_TENANT_ID?.trim()
  if (!tenantId || tenantId.length > 120 || !/^\S{32,}$/.test(env.DAECHION_API_KEY || ''))
    throw Error('LMS_CONFIGURATION_REQUIRED')
  const origin = env.REGULAR27_ORIGIN
  if (!origin || !URL.canParse(origin) || new URL(origin).origin !== origin ||
      !origin.startsWith('https://') || env.DAECHION_BILLING_CALLBACK_URL !== origin+'/api/daechion/payssam/notification')
    throw Error('INVALID_BILLING_CALLBACK')
  if (!/^[\w-]{20,200}$/.test(env.REGULAR27_SHEET_ID || '')) throw Error('ROSTER_FILE_MISMATCH')
  return { command, dbName, tenantId, scope:command === 'worker' ? {from} : {studentKey,registrationId} }
}

// A quarantined Chromium process can retain the session lock indefinitely. Watch
// outside the entire DB callback, even during a stuck rollback after a browser error.
async function monitored(access, action) {
  if (!access.isAvailable()) throw Error(restart)
  let timer
  const quarantine = new Promise((_,reject) => {
    timer = setInterval(() => { if (!access.isAvailable()) reject(Error(restart)) }, 250)
  })
  try {
    const result = await Promise.race([quarantine,action()])
    if (!access.isAvailable() || fatal(result)) throw Error(restart)
    if (!['empty','pending','done','manual','review','stale'].includes(result)) throw Error('INVALID_RESULT')
    return result
  } catch (error) {
    if (!access.isAvailable() || fatal(error)) throw Error(restart)
    throw error
  } finally { clearInterval(timer) }
}

async function run(args, env, deps = {}) {
  const cfg = settings(args,env)
  const withClient = deps.withClient ?? withAutomationClient
  const checked = fn => withClient(async db => {
    const { rows:[info] } = await db.query(
      'SELECT current_database() AS name, roster_file=$1 AS matched, roster_imported_at IS NOT NULL AS ready ' +
      'FROM regular27.intake WHERE singleton',[env.REGULAR27_SHEET_ID])
    if (!info || info.name !== cfg.dbName) throw Error('DATABASE_MISMATCH')
    if (info.ready && !info.matched) throw Error('ROSTER_FILE_MISMATCH')
    if (cfg.command !== 'check' && !info.ready) throw Error('REGULAR_NOT_READY')
    return fn(db,info.ready)
  })
  const api = daechionClient({apiKey:env.DAECHION_API_KEY,fetcher:deps.fetcher})
  const {accountId,read} = payssamBillingProvider({apiKey:env.PAYSSAM_API_KEY,member:env.PAYSSAM_MEMBER,
    merchant:env.PAYSSAM_MERCHANT,callbackUrl:env.DAECHION_BILLING_CALLBACK_URL,fetcher:deps.fetcher})
  // Same encrypted store and tenant lock as the existing order worker. A session
  // owns its own connection; no transaction is held open during browser/network I/O.
  const sessions = browserSessionStore(env,checked)
  const access = (deps.makeAccess ?? browserAccessProvider)(env,api,{sessions,chromium:deps.chromium})
  const ports = {tenantId:cfg.tenantId,api,access,payment:{accountId,read},tagsEnabled:env.REGULAR27_LMS_TAGS_ENABLED==='true'}
  const ready = await checked(async (db,imported) => {
    await db.query('SELECT phase,account,bill_id,paid_at FROM regular27.bills LIMIT 0')
    await db.query('SELECT registration_id,state,manual_access FROM regular27.lms_jobs LIMIT 0')
    await db.query('SELECT registration_id,binding,reason FROM regular27.lms_guard LIMIT 0')
    await db.query('SELECT registration_id,binding,state FROM regular27.lms_bill_checks LIMIT 0')
    await db.query('SELECT registration_id,binding,held,offered,web_request FROM regular27.lms_bill_input LIMIT 0')
    if (cfg.command.startsWith('check') && (await db.query('SELECT missing FROM regular27.lms_source_check')).rows[0]?.missing!==false)
      throw Error('REGULAR_LMS_CLAIM_SOURCES_REQUIRED')
    if (ports.tagsEnabled) {
      if (typeof access.ensureRegularTag!=='function') throw Error('LMS_CONFIGURATION_REQUIRED')
      await db.query('SELECT tag_state,tag_updated_at FROM regular27.lms_jobs LIMIT 0')
    }
    await db.query('SELECT registration_id,lecture_id,state,first_video_verified FROM regular27.lms_grants LIMIT 0')
    await db.query('SELECT tenant_id,seed_fingerprint,state_ciphertext,revision,updated_at FROM daechion_automation.browser_sessions LIMIT 0')
    return imported
  })
  if (cfg.command === 'check') return {schema:'regular27',configured:true,rosterReady:ready}
  const runNext = deps.runNext ?? require('../.regular-build/lib/regular/lms.js').runNextLms
  const {signal} = deps
  const once = () => monitored(access, () => checked(db =>
    signal?.aborted ? 'empty' : runNext(db,ports,cfg.scope,true)))
  if (cfg.command === 'one') return {lms:await once()}

  // A slow browser job or a failed catalog read must not serialise unrelated
  // registration work. Only API reads, never browser or payment calls, here.
  const checkWaiting=deps.checkWaiting ?? require('../.regular-build/lib/regular/lms.js').checkWaitingLms
  if (cfg.command==='check-one') return {preflight:await checked(db=>checkWaiting(db,ports,cfg.scope))}
  const stop=new AbortController()
  const checking=signal ? AbortSignal.any([signal,stop.signal]) : stop.signal
  const catalog=async()=>{
    while (!checking.aborted) {
      let wait=5000
      try {
        const status=await checked(db=>checking.aborted ? 'empty' : checkWaiting(db,ports,cfg.scope))
        if (status!=='empty') wait=500
      } catch {console.error('REGULAR_LMS_BILL_CHECK_FAILED')}
      if (!checking.aborted) await pause(wait,undefined,{signal:checking}).catch(()=>{})
    }
  }
  const pending=catalog()
  try {return await enrollmentLoop(once,signal,deps.pause ?? pause)}
  finally {
    stop.abort()
    // The browser restart path must not wait for a hung network call.
    if (access.isAvailable()) await pending
  }
}

async function enrollmentLoop(once,signal,delay) {
  let retryMs = 5000
  while (!signal?.aborted) {
    let wait
    try {
      const status = await once()
      if (status !== 'empty') console.log(JSON.stringify({lms:status}))
      wait = status === 'empty' || status === 'stale' ? 5000 : 500
      retryMs = 5000
    } catch (error) {
      if (safe.has(error?.message)) throw error
      console.error('REGULAR_LMS_STEP_FAILED')
      wait = retryMs
      retryMs = Math.min(60000,retryMs * 2)
    }
    if (signal?.aborted) break
    try { await delay(wait,undefined,{signal}) }
    catch (error) { if (!signal?.aborted) throw error }
  }
  return {stopped:true}
}

module.exports = {run}
if (require.main === module) {
  const controller = new AbortController()
  for (const name of ['SIGINT','SIGTERM']) process.once(name, () => controller.abort())
  run(process.argv.slice(2),process.env,{signal:controller.signal})
    .then(result=>console.log(JSON.stringify(result)))
    .catch(error=>{
      console.error(safe.has(error?.message) ? error.message : 'REGULAR_LMS_FAILED')
      // An exit code alone cannot stop an open browser holding the session lock.
      if (fatal(error)) process.exit(1)
      process.exitCode=1
    })
}
