// Run locally by the administrator. Login is completed by the person, never by
// entering a password in source code, chat or a command-line argument.
const {mkdir,writeFile,readFile,rename,unlink}=require('node:fs/promises')
const {randomUUID}=require('node:crypto')
const {join}=require('node:path')
const {createInterface}=require('node:readline/promises')
const {storageState,academyPath}=require('./provider.cjs')
const {setTimeout:wait}=require('node:timers/promises')
let phase='ARGUMENTS'
async function saveVerified(directory,json){
  storageState(json)
  await mkdir(directory,{recursive:true,mode:0o700})
  const path=join(directory,'admin.storage-state.json'),temp=join(directory,randomUUID()+'.tmp')
  try{
    await writeFile(temp,json,{flag:'wx',mode:0o600,flush:true})
    if(await readFile(temp,'utf8')!==json)throw Error('AUTH_STATE_WRITE')
    await rename(temp,path)
  }finally{await unlink(temp).catch(()=>{})}
  const saved=await readFile(path,'utf8')
  if(saved!==json)throw Error('AUTH_STATE_READBACK')
  storageState(saved)
  return path
}
// Diagnostic output is local and restricted to fixed labels. Never log a URL,
// query string, account, user input, DOM or an exception from the browser.
async function adminCheck(page){
  const target='https://parkkyojoon.daechion.com/crm/lectures'
  const heading=page.getByRole('heading',{name:'강의 관리',exact:true})
  const tab=page.getByRole('tab',{name:'강의 목록',exact:true})
  const admin=page.getByRole('link',{name:'관리자',exact:true})
  const current=page.url()
  const path=academyPath(current,'/crm/lectures')
  const n=await admin.count()
  const href=n===1?await admin.getAttribute('href',{timeout:1500}):null
  const link=academyPath(href,'/crm/admin')
  const checks={page:path?(current===target?'exact':'normalized'):'other',heading:await heading.count(),tab:await tab.count(),
    admin:n,link:link?(href==='/crm/admin'?'exact':'normalized'):'other'}
  if(!link&&href){
    try{
      const dest=new URL(href,target)
      if(dest.origin===new URL(target).origin){
        checks.link=dest.pathname.startsWith('/crm/admin/')?'admin_child':dest.pathname.startsWith('/crm/')?'crm_other':'other'
      }
    }catch{}
  }
  const verified=path&&link&&checks.heading===1&&checks.tab===1&&await heading.isVisible()&&await tab.isVisible()&&
    await admin.isVisible()&&page.url()===current
  return {...checks,verified}
}
async function waitForVerification(page,interactive){
  const directory=join(__dirname,'.auth')
  await mkdir(directory,{recursive:true,mode:0o700})
  const limit=Date.now()+(interactive?1200000:15000)
  let last='',next=Date.now()+12000
  while(Date.now()<limit&&!page.isClosed()){
    const report=await adminCheck(page).catch(()=>({verified:false,page:'loading'}))
    const data=JSON.stringify(report)
    if(data!==last){
      await writeFile(join(directory,'admin-check.json'),data,{mode:0o600})
      last=data
    }
    if(report.verified)return
    if(Date.now()>next){
      console.log('관리자 화면 확인 중입니다. 대치온의 강의 관리 목록을 열고 Chrome 창은 닫지 마세요.')
      next=Date.now()+60000
    }
    await wait(1000)
  }
  throw Error('AUTH_SESSION_UNCONFIRMED')
}
async function main(){
  const args=process.argv.slice(2)
  const waitForAdmin=args.length===1&&args[0]==='--wait-for-admin'
  // Accept the legacy argument for existing launchers; no course is required.
  if(!waitForAdmin&&args.length&&(args.length!==2||args[0]!=='--lecture-id'||!/^\d+$/.test(args[1])||!Number.isSafeInteger(Number(args[1]))||Number(args[1])<=0))throw Error('AUTH_ARGUMENTS_REQUIRED')
  const {chromium}=require('playwright')
  phase='BROWSER_START'
  const browser=await chromium.launch({headless:false,channel:'chrome'})
  const terminal=waitForAdmin?null:createInterface({input:process.stdin,output:process.stdout})
  try{
    const context=await browser.newContext(),page=await context.newPage()
    const target='https://parkkyojoon.daechion.com/crm/lectures'
    phase='INITIAL_PAGE'
    await page.goto(target)
    console.log('열린 대치온 브라우저에서 관리자로 직접 로그인하세요. 비밀번호를 이 창에 입력하지 마세요.')
    phase='LOGIN_WAIT'
    if(waitForAdmin){
      console.log('로그인 후 강의 관리 목록을 열어 주세요. 관리자 권한을 확인하면 이 컴퓨터의 비공개 .auth 파일에 자동 저장하고 Chrome 창을 닫습니다.')
      await page.getByRole('link',{name:'관리자',exact:true}).first().waitFor({state:'visible',timeout:1200000})
    }else{
      await terminal.question('로그인을 마쳤으면 여기서 Enter를 누르세요. 인증 상태를 이 컴퓨터의 비공개 .auth 파일로 저장합니다: ')
    }
    phase='TARGET_PAGE'
    await page.goto(target)
    phase='ADMIN_PAGE_VERIFY'
    await waitForVerification(page,waitForAdmin)
    phase='STATE_READ'
    const json=JSON.stringify(await context.storageState())
    phase='STATE_VALIDATE'
    storageState(json)
    phase='FILE_SAVE'
    await saveVerified(join(__dirname,'.auth'),json)
    console.log('관리자 인증 파일 저장 및 읽기 확인 완료. 파일 내용은 채팅이나 Git에 보내지 마세요.')
  }finally{terminal?.close();await browser.close()}
}
module.exports={saveVerified,adminCheck}
// Closing a terminal can leave readline.question unsettled. Fail closed on EOF.
if(require.main===module){
  process.exitCode=1
  main().then(()=>{process.exitCode=0}).catch(async error=>{
    // Before INITIAL_PAGE no account, URL, token or password has been supplied.
    // Keep startup diagnostics local so the person need not paste browser logs.
    if(phase==='BROWSER_START'){
      try{
        const directory=join(__dirname,'.auth')
        await mkdir(directory,{recursive:true,mode:0o700})
        await writeFile(join(directory,'browser-start-error.json'),JSON.stringify({phase,message:String(error?.message??'').slice(0,12000)}),{mode:0o600})
      }catch{}
    }
    console.error('AUTH_SESSION_UNCONFIRMED: '+phase+' ('+(error?.name==='TimeoutError'?'Timeout':'Error')+')')
    process.exitCode=1
  })
}
