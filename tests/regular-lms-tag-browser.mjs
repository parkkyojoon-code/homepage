// Local-only Chromium fixture. Every request is fulfilled in memory, including reloads.
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import provider from '../workers/daechion/browser/provider.cjs'

if(process.argv.slice(2).join(' ')!=='--local-only')throw Error('Explicit --local-only required')
const {chromium}=createRequire(import.meta.url)('../workers/daechion/browser/node_modules/playwright')
const origin='https://parkkyojoon.daechion.com'
const env={DAECHION_CONTENT_BROWSER_ENABLED:'true',DAECHION_CONTENT_BROWSER_VERIFIED:'true',
  DAECHION_TENANT_ID:'test',REGULAR27_LMS_TAGS_ENABLED:'true',DAECHION_BROWSER_STORAGE_STATE:JSON.stringify({
    cookies:[],origins:[{origin,localStorage:[{name:'fixture',value:'synthetic'}]}]})}
const profile={id:71,name:'검수 학생',studentPhoneNumber:'01000001234'}
const api={me:async()=>({tenantId:'test'}),student:async()=>profile,students:async()=>[profile]}

async function scenario(mode,html){
  let guards=0,writes=0,launches=0
  const launch=async options=>{
    launches++
    const browser=await chromium.launch(options)
    return {close:()=>browser.close(),newContext:async config=>{
      const context=await browser.newContext({...config,serviceWorkers:'block'})
      const newPage=context.newPage.bind(context)
      context.newPage=async()=>{
        const page=await newPage()
        await page.exposeFunction('observe',()=>{writes++})
        await page.route('**/*',route=>{
          if(route.request().url()!==origin+'/crm/students/list')return route.abort()
          return route.fulfill({contentType:'text/html; charset=utf-8',body:html})
        })
        return page
      }
      return context
    }}
  }
  const access=provider.browserAccessProvider(env,api,{launch,operationTimeoutMs:11000,cleanupTimeoutMs:1700})
  const input={studentId:71,studentName:profile.name,studentPhone:profile.studentPhoneNumber,tag:'수리논술 일산',
    beforeWrite:async()=>{guards++;if(mode==='blocked')throw Error('lease lost')}}
  const attempt=access.ensureRegularTag(input)
  if(mode==='normal'){
    assert.deepEqual(await attempt,{verified:true,studentId:71,tag:input.tag})
    assert.equal(guards,1)
  }else await assert.rejects(attempt,/CONTENT_ACCESS_UNCONFIRMED/)
  assert.equal(launches,1)
  assert.equal(guards,['normal','blocked','unsaved','lost'].includes(mode)?1:0,mode)
  assert.equal(writes,['normal','unsaved','lost'].includes(mode)?1:0,mode)
}

function pageHtml(mode){
  return `<!DOCTYPE html><meta charset="utf-8">
    <h1 id="heading">학생 관리</h1>
    <input placeholder="검색어 입력">
    <button id="filterButton">필터</button>
    <button id="tagFilter" hidden>태그</button>
    <div role="tooltip" id="tagOptions" hidden>태그 선택한 태그를 하나라도 가지고 있으면 표시
      <button hidden id="clear">해제</button>
      <div><input type="checkbox"><div><span>수리논술 대치</span></div></div>
      <div><input type="checkbox"><div><span>수리논술 일산</span></div></div>
    </div>
    <table><tbody><tr data-row-id="71">
      <td><input type="checkbox"></td><td></td><td></td><td>검수 학생</td><td></td>
      <td>${mode==='phone'?'010-0000-1235':'010-0000-1234'}</td>
    </tr></tbody></table>
    <button id="edit">학생 정보 수정</button>
    <div id="modal" role="dialog" hidden>
      <h2>학생 정보 일괄 수정</h2>
      선택된 ${mode==='multiple'?'2':'1'}명의 <button>태그</button> 에
      <button id="selectTag">태그 선택</button> 를
      <button>${mode==='replace'?'교체':'추가'}</button> 합니다.
      <button id="commit" disabled>확인 Ctrl+Enter</button>
    </div>
    <div id="options" role="presentation" hidden><div><span>수리논술 일산</span></div><div><span>수리논술 대치</span></div></div>
    <script>
      const mode=${JSON.stringify(mode)}
      filterButton.onclick=()=>tagFilter.hidden=false
      tagFilter.onclick=()=>tagOptions.hidden=false
      heading.onclick=()=>tagOptions.hidden=true
      document.querySelector('input[placeholder]').onkeydown=()=>{
        if(mode==='lost')tagOptions.querySelectorAll('input').forEach(el=>el.checked=false)
      }
      tagOptions.onclick=e=>{
        if(e.target.tagName!=='SPAN')return
        e.target.parentElement.parentElement.querySelector('input').checked=true
        document.querySelector('tr').hidden=localStorage.getItem('tag')!==e.target.textContent
        clear.hidden=false
      }
      edit.onclick=()=>modal.hidden=false
      selectTag.onclick=()=>options.hidden=false
      options.onclick=event=>{
        selectTag.textContent=mode==='wrong'?'2개 선택됨':'1개 선택됨'
        selectTag.dataset.selected=event.target.textContent
        commit.disabled=false
      }
      document.onkeydown=event=>{if(event.key==='Escape')options.hidden=true}
      commit.onclick=async()=>{
        await window.observe()
        if(mode!=='unsaved')localStorage.setItem('tag',selectTag.dataset.selected)
        modal.hidden=true
      }
    </script>`
}

for(const mode of ['normal','phone','multiple','replace','wrong','blocked','lost','unsaved'])await scenario(mode,pageHtml(mode))
console.log('태그 저장 전 학생 번호·인원·추가 방식·결제 확인 및 저장 후 재조회 검수 통과')
