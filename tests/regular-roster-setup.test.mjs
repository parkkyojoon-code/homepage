import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execute} from '../scripts/regular-roster-setup.cjs'
import {googleSheetsApi} from '../.regular-build/lib/daechion/google-sheets.js'

const file='fixture_2027_roster_sheet'
const url='postgresql://regular27_roster:'+'a'.repeat(64)+'@postgres.railway.internal:5432/railway'
const setup='postgresql://postgres:test@postgres.railway.internal:5432/railway'
const config={RAILWAY_PROJECT_NAME:'pkjmath 홈페이지',RAILWAY_ENVIRONMENT_NAME:'production',
  RAILWAY_SERVICE_NAME:'regular27-roster',REGULAR27_DATABASE_NAME:'railway',
  DAECHION_DATABASE_URL:url,REGULAR27_SHEET_ID:file,REGULAR27_GOOGLE_CREDENTIALS:'{}',
  REGULAR27_MONTH_GIDS:JSON.stringify(Object.fromEntries(
    Array.from({length:12},(_,i)=>['2027-'+String(i+1).padStart(2,'0'),i+1])))}

test('명단 연결 점검은 실행 스위치·중복 인증·다른 서비스·불완전한 월 설정을 거부한다',async()=>{
  for(const change of [
    {REGULAR27_SHEETS_ENABLED:'true'},{REGULAR27_SHEETS_LOOP_ENABLED:'true'},
    {REGULAR27_SETUP_DATABASE_URL:setup},{REGULAR27_GOOGLE_CREDENTIALS:''},
    {RAILWAY_SERVICE_NAME:'homepage'},{RAILWAY_ENVIRONMENT_NAME:'preview'},
    {DAECHION_DATABASE_URL:setup},{DAECHION_DATABASE_URL:url+'?user=postgres'},
    {REGULAR27_GOOGLE_CREDENTIALS:'',REGULAR27_SETUP_DATABASE_URL:setup.replace('postgres.','other.')},
    {REGULAR27_MONTH_GIDS:'{"2027-01":1}'},
  ]){
    await assert.rejects(execute({...config,...change},()=>assert.fail('must not connect')),/INVALID_TARGET|INVALID_ROSTER_TARGETS/)
  }
})

test('실제 접속 계정을 확인하고 점검용 트랜잭션은 읽기 전용으로 연다',async()=>{
  for(const login of ['postgres','regular27_roster']){
    const queries=[]
    const db={on(){},async connect(){},async end(){queries.push('ended')},async query(q){
      queries.push(q)
      if(q.includes('current_database()'))return {rows:[{name:'railway',login}]}
      if(q!=='BEGIN READ ONLY')throw Error('scope check')
    }}
    await assert.rejects(execute(config,()=>db),login==='postgres'?/WRONG_DATABASE/:/scope check/)
    assert.equal(queries.at(-1),'ended')
    assert.equal(queries.includes('BEGIN READ ONLY'),login!=='postgres')
  }
})

test('점검용 시트 인증은 다른 파일 조회와 쓰기를 네트워크 요청 전에 차단한다',async()=>{
  const api=googleSheetsApi('{"client_email":"fixture","private_key":"fixture"}',file)
  const path='/spreadsheets/'+file
  for(const args of [['GET',path+'2?fields=test'],['POST',path+':batchUpdate',{}],
    ['GET',path+'?fields=test',{}],['GET',path+'/values/other']])
    await assert.rejects(api.call(...args),/INVALID_SHEETS_PATH/)
})
