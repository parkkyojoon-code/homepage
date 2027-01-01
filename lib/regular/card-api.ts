import {createRequire} from 'node:module'
import path from 'node:path'
import type {SheetsApi} from '../daechion/sheets-publisher'

type Client={request(options:unknown):Promise<{data:Record<string,unknown>}>}
type Google={auth:{GoogleAuth:new (options:unknown)=>{getClient():Promise<Client>}}}

// Do not share the roster writer's access scope, even if the operator has
// granted one service account both jobs. Only this response file may be read.
export function cardApi(raw:string,fileId:string):SheetsApi {
  let credentials
  try {credentials=JSON.parse(raw)} catch {throw Error('INVALID_CARD_CREDENTIALS')}
  const {client_email,private_key}=credentials??{}
  if (!/^[\w-]{20,200}$/.test(fileId)||typeof client_email!=='string'||
      !/^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/.test(client_email)||
      typeof private_key!=='string'||!private_key.startsWith('-----BEGIN PRIVATE KEY-----'))
    throw Error('INVALID_CARD_CREDENTIALS')
  const {google}=createRequire(path.join(process.cwd(),'package.json'))('googleapis') as {google:Google}
  const auth=new google.auth.GoogleAuth({credentials:{type:'service_account',client_email,private_key},
    scopes:['https://www.googleapis.com/auth/spreadsheets.readonly']})
  return {async call(method,requestPath,body) {
    if (method!=='GET'||body!==undefined||!requestPath.startsWith('/spreadsheets/'+fileId+'?'))
      throw Error('INVALID_CARD_TARGET')
    try {
      const client=await auth.getClient()
      return (await client.request({url:'https://sheets.googleapis.com/v4'+requestPath,method,
        timeout:15000,retry:false,maxRedirects:0})).data
    } catch {throw Error('CARD_READ_UNCONFIRMED')}
  }}
}
