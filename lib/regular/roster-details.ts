import {z} from 'zod'
import {isDeepStrictEqual} from 'node:util'
import type {SheetsApi} from '../daechion/sheets-publisher'
import type {RosterTarget} from './sheets'

const headings=['알림톡 수신 번호','실제 수납액(원)','수납일']
const fields='spreadsheetId,sheets(properties(sheetId,title),data(startRow,startColumn,rowData(values(userEnteredValue))))'
const details=z.object({noticePhone:z.string().regex(/^010\d{8}$/),
  paidAmount:z.number().int().positive().nullable(),paidOn:z.iso.date().nullable()})
  .refine(d=>(d.paidAmount===null)===(d.paidOn===null))
export type DetailValues=z.infer<typeof details>
const meta=z.object({spreadsheetId:z.string(),sheets:z.array(z.object({
  properties:z.object({sheetId:z.number(),title:z.string(),gridProperties:z.object({
    rowCount:z.number().int().min(2),columnCount:z.number().int().positive()}).optional()})}))})
const grids=z.object({spreadsheetId:z.string(),sheets:z.array(z.object({
  properties:z.object({sheetId:z.number(),title:z.string()}),
  data:z.array(z.object({startRow:z.literal(1),startColumn:z.literal(0).optional(),rowData:z.array(z.object({
    values:z.array(z.object({userEnteredValue:z.record(z.string(),z.unknown()).optional()})).optional()}))})).length(1),
})).length(1)})
const cells=(values:(string|number|null)[])=>values.map(v=>v===null?{}:{
  userEnteredValue:typeof v==='number'?{numberValue:v}:{stringValue:v}})
const columns=({noticePhone,paidAmount,paidOn}:DetailValues)=>cells([noticePhone,paidAmount,paidOn])

// These cells are owned only after all three headers are installed together.
// Read literal inputs (including formulas), never a rendered phone or formatted
// price. The server-supplied phone stays a string so its leading zero survives.
export async function publishDetails(api:SheetsApi,t:RosterTarget,entry:unknown,previous:unknown){
  const now=details.safeExtend({studentKey:z.string().regex(/^R27-\d+$/),month:z.string().regex(/^2027-\d{2}$/)}).safeParse(entry)
  if(!now.success)return 'review'
  const {studentKey}=now.data
  const old=details.safeParse(previous)
  const prior=old.success?columns(old.data):cells([null,null,null])
  const desired=columns(now.data)
  const title='2027년 '+Number(now.data.month.slice(-2))+'월'
  const root='/spreadsheets/'+t.spreadsheetId
  const sheetId=t.monthGid
  const metadata=meta.safeParse(await api.call('GET',root+'?fields=spreadsheetId,sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))'))
  if(!metadata.success||metadata.data.spreadsheetId!==t.spreadsheetId)return 'review'
  const tab=metadata.data.sheets.find(s=>s.properties.sheetId===sheetId && s.properties.title===title)
  const grid=tab?.properties.gridProperties
  if(!grid||grid.columnCount<12||grid.rowCount>5000)return 'review'
  async function plan(width:number){
    const range="'"+title+"'!A2:"+String.fromCharCode(64+Math.min(width,15))+grid!.rowCount
    const response=grids.safeParse(await api.call('GET',root+'?fields='+fields+'&ranges='+encodeURIComponent(range)))
    if(!response.success||response.data.spreadsheetId!==t.spreadsheetId)return null
    const sheet=response.data.sheets[0]
    if(sheet.properties.sheetId!==sheetId||sheet.properties.title!==title)return null
    const rows=sheet.data[0].rowData
    const matches=rows.filter((row,i)=>i>0 && row.values?.[0]?.userEnteredValue?.stringValue===studentKey)
    if(matches.length!==1 || rows[0].values?.[0]?.userEnteredValue?.stringValue!=='관리번호')return null
    const extract=(row:typeof rows[number])=>[12,13,14].map(i=>row.values?.[i]??{})
    const empty=cells([null,null,null])
    const newHeaders=isDeepStrictEqual(extract(rows[0]),empty)
    const header=cells(headings)
    if(newHeaders?rows.some(r=>!isDeepStrictEqual(extract(r),empty)):!isDeepStrictEqual(extract(rows[0]),header))return null
    const existing=extract(matches[0])
    if(isDeepStrictEqual(existing,desired))return []
    if(!isDeepStrictEqual(existing,prior))return null
    const write=(rowIndex:number,values:ReturnType<typeof cells>)=>({updateCells:{
      start:{sheetId,rowIndex,columnIndex:12},rows:[{values}],fields:'userEnteredValue'}})
    return [
      ...(width<15?[{appendDimension:{sheetId,dimension:'COLUMNS',length:15-width}}]:[]),
      ...(newHeaders?[write(1,header)]:[]),
      write(rows.indexOf(matches[0])+1,desired),
    ]
  }
  const requests=await plan(grid.columnCount)
  if(!requests)return 'review'
  if(!requests.length)return 'synced'
  await api.call('POST',root+':batchUpdate',{requests})
  return (await plan(15))?.length===0?'synced':'review'
}
