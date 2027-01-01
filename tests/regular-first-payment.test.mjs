import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import {initialize,inspect,apply,payment} from '../workers/regular/qa/first-payment.cjs'

const pin={tenantId:'test-only',title:'[검수 전용] 온라인',lectureId:'100',first:'101',second:'102'}
const catalog={tenantId:pin.tenantId,lectures:[{id:'100',name:pin.title,opened:true,
  lessons:[{id:'101',name:'1~4주'},{id:'102',name:'5~8주'}]}]}
const student={name:'검수학생',studentPhone:'01000001001'}

test('단건 결제 검수는 금액·차시·수신자·접수번호를 고정하고 자동 발송하지 않는다',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await assert.rejects(initialize(db,catalog,{...pin,tenantId:'other'}))
  await assert.rejects(initialize(db,catalog,{...pin,first:'102'}))
  const live={...catalog,lectures:[{...catalog.lectures[0],name:'오페론'}]}
  await assert.rejects(initialize(db,live,{...pin,title:'오페론'}))
  await initialize(db,catalog,pin)
  const {revision,submitted,bills}=await inspect(db,catalog,pin)
  assert.equal(submitted,false)
  assert.equal(bills,0)
  const body={...student,revision}
  await assert.rejects(apply(db,catalog,pin,{...body,tuition:1}))
  await assert.rejects(apply(db,catalog,pin,{...body,revision:randomUUID()}))
  const submissions=await Promise.allSettled([apply(db,catalog,pin,body),apply(db,catalog,pin,{...body,studentPhone:'01000001002'})])
  assert.deepEqual(submissions.map(s=>s.status),['fulfilled','rejected'])
  await assert.rejects(apply(db,catalog,pin,body))
  await assert.rejects(initialize(db,catalog,pin))
  assert.deepEqual(await inspect(db,catalog,pin),{revision,submitted:true,bills:0})
  const {rows:[{id}]}=await db.query('SELECT id FROM regular27.registrations')
  const approved={...student,registrationId:id}
  const sent=[]
  const provider={accountId:'qa',async send(job){sent.push(job);return 'SENT'},
    async read(billId){return {state:'W',billId,amountWon:1200}}}
  const check=(command,contact=approved)=>payment(db,catalog,pin,command,contact,provider)
  await assert.rejects(check('worker'))
  await assert.rejects(check('send-one',{...approved,registrationId:randomUUID()}))
  await assert.rejects(check('send-one',{...approved,studentPhone:'01000001002'}))
  await assert.rejects(payment(db,live,pin,'send-one',approved,provider))
  await db.query('UPDATE regular27.registrations SET tuition=1001')
  await assert.rejects(check('send-one'))
  await db.query('UPDATE regular27.registrations SET tuition=1000')
  assert.equal(sent.length,0)
  assert.equal(await check('send-one'),'sent')
  assert.equal(await check('send-one'),'empty')
  assert.equal(sent.length,1)
  assert.equal(sent[0].recipientPhone,student.studentPhone)
  assert.equal(sent[0].amountWon,1200)
  assert.match(sent[0].productName,/^\[검수 전용\]/)
  await db.query('UPDATE regular27.bills SET next_check=now()')
  assert.equal(await check('poll-one'),'waiting')
  assert.equal((await inspect(db,catalog,pin)).bills,1)
})
