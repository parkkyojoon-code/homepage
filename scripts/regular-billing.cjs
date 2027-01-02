/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS entry point for the isolated regular build. */
/* Dedicated first-registration worker. Only status codes go to stdout/stderr. */
const { setTimeout: pause } = require('node:timers/promises')
const { z } = require('zod')
const { withAutomationClient } = require('../.regular-build/lib/daechion/database.js')
const { payssamBillingProvider } = require('../.regular-build/lib/daechion/payssam.js')
const { sendNextBill, pollNextPayment, verifyNextBillClosure } = require('../.regular-build/lib/regular/billing.js')

function settings(args, env) {
  const [command, dbName, studentKey, registrationId] = args
  const targeted = command === 'send-one' || command === 'poll-one'
  // Keep legacy student-only reads. A supplied registration ID must never be
  // dropped or silently downgraded to a less specific lookup.
  const scoped = command === 'send-one' || (command === 'poll-one' && args.length === 4)
  if (!['check','send-one','poll-one','worker'].includes(command) || !dbName ||
      args.length !== (scoped ? 4 : targeted ? 3 : 2) ||
      (targeted && !/^R27-\d{3,10}$/.test(studentKey)) ||
      (scoped && !z.uuidv4().safeParse(registrationId).success))
    throw Error('INVALID_COMMAND')
  const loop = command === 'worker'
  const enabled = env.REGULAR27_BILLING_ENABLED === 'true'
  if (loop && env.REGULAR27_BILLING_LOOP_ENABLED !== 'true') throw Error('LOOP_DISABLED')
  if (command !== 'check' && env.REGULAR27_PAYMENT_ENABLED !== 'true') throw Error('PAYMENT_DISABLED')
  if (command === 'send-one' && !enabled) throw Error('BILLING_DISABLED')
  const send = command === 'send-one' || (loop && enabled)
  const from = env.REGULAR27_BILLING_FROM
  if (loop && send && !z.iso.datetime({offset:true}).safeParse(from).success) throw Error('START_TIME_REQUIRED')
  const origin = env.REGULAR27_ORIGIN
  if (!origin || !URL.canParse(origin) || new URL(origin).origin !== origin ||
      !origin.startsWith('https://') || env.DAECHION_BILLING_CALLBACK_URL !== origin+'/api/daechion/payssam/notification')
    throw Error('INVALID_BILLING_CALLBACK')
  if (!/^[\w-]{20,200}$/.test(env.REGULAR27_SHEET_ID || '')) throw Error('ROSTER_FILE_MISMATCH')
  return { dbName, command, send, sendScope:loop ? {from} : {studentKey,registrationId},
    pollScope:loop ? {all:true} : scoped ? {studentKey,registrationId} : {studentKey} }
}

async function run(args, env, deps = {}) {
  const cfg = settings(args, env)
  const provider = payssamBillingProvider({apiKey:env.PAYSSAM_API_KEY,member:env.PAYSSAM_MEMBER,
    merchant:env.PAYSSAM_MERCHANT,callbackUrl:env.DAECHION_BILLING_CALLBACK_URL,fetcher:deps.fetcher})
  const withClient = deps.withClient ?? withAutomationClient
  const checked = fn => withClient(async db => {
    const {rows:[info]} = await db.query(`SELECT current_database() AS name,
      roster_file=$1 AS matched, roster_imported_at IS NOT NULL AS ready
      FROM regular27.intake WHERE singleton`,[env.REGULAR27_SHEET_ID])
    if (info.name !== cfg.dbName) throw Error('DATABASE_MISMATCH')
    if (info.ready && !info.matched) throw Error('ROSTER_FILE_MISMATCH')
    if (cfg.command !== 'check' && !info.ready) throw Error('REGULAR_NOT_READY')
    return fn(db,info.ready)
  })
  const ready = await checked(async (db,imported) => {
    await db.query('SELECT phase,next_check,check_token,reason FROM regular27.bills LIMIT 0')
    // A paid bill must be able to queue its access work in the same transaction.
    await db.query('SELECT registration_id FROM regular27.lms_jobs LIMIT 0')
    await db.query('SELECT registration_id,lecture_id FROM regular27.lms_grants LIMIT 0')
    if (cfg.command==='check' || cfg.command==='send-one') {
      await db.query('SELECT registration_id FROM regular27.lms_bill_ready LIMIT 0')
      if ((await db.query('SELECT missing FROM regular27.lms_source_check')).rows[0]?.missing!==false)
        throw Error('REGULAR_LMS_CLAIM_SOURCES_REQUIRED')
    }
    return imported
  })
  if (cfg.command === 'check') return {schema:'regular27',configured:true,rosterReady:ready}
  // Missing gates fail dispatch closed without stopping receipt polling.
  const send = () => checked(db => sendNextBill(db,provider,cfg.sendScope,true))
  const poll = () => checked(db => pollNextPayment(db,provider,cfg.pollScope))
  if (cfg.command === 'send-one') return {dispatch:await send()}
  if (cfg.command === 'poll-one') return {payment:await poll()}

  // A failing send must not suppress checks for bills already on phones, or vice versa.
  const signal = deps.signal
  async function step(label, action) {
    try {
      const result = await action()
      if (result !== 'empty') console.log(JSON.stringify({[label]:result}))
      return result !== 'empty'
    } catch {
      console.error('REGULAR_' + label.toUpperCase() + '_FAILED')
      return false
    }
  }
  while (!signal?.aborted) {
    const checkedPayment = await step('payment',poll)
    const dispatched = cfg.send && !signal?.aborted && await step('dispatch',send)
    const closed = !signal?.aborted && await step('closure',()=>checked(db=>verifyNextBillClosure(db,provider)))
    if (signal?.aborted) break
    try { await pause(checkedPayment || dispatched || closed ? 500 : 5000,undefined,{signal}) }
    catch (error) {if (!signal?.aborted) throw error}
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
      const safe = ['INVALID_COMMAND','LOOP_DISABLED','PAYMENT_DISABLED','BILLING_DISABLED','REGULAR_LMS_CLAIM_SOURCES_REQUIRED',
        'START_TIME_REQUIRED','INVALID_BILLING_CALLBACK','BILLING_PROVIDER_NOT_CONFIGURED',
        'DATABASE_MISMATCH','REGULAR_NOT_READY','ROSTER_FILE_MISMATCH','DAECHION_DATABASE_NOT_CONFIGURED']
      console.error(safe.includes(error?.message) ? error.message : 'REGULAR_BILLING_FAILED')
      process.exitCode=1
    })
}
