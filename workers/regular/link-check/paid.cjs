/* eslint-disable @typescript-eslint/no-require-imports -- Isolated paid rehearsal only. */
'use strict'
const tls=require('node:tls')
const {once}=require('node:events')
const host='postgres.railway.internal'
const database='operon_link_checkout_qa'
const user='operon_link_reader'
const sheet='isolated-operon-payment-qa-only'
function mode(env){
  const value=env.REGULAR27_LINK_PAID_MODE
  if(!value && !env.REGULAR27_LINK_DB_PASSWORD)return 'socket'
  if(!['probe','paid'].includes(value) ||
    env.RAILWAY_SERVICE_NAME!=='regular27-link-check' ||
    env.RAILWAY_PUBLIC_DOMAIN!=='regular27-link-check-production.up.railway.app' ||
    env.RAILWAY_PROJECT_ID!=='75da712b-20f4-43f2-a63f-83983335ec97' ||
    env.RAILWAY_SERVICE_ID!=='080e2db7-96cf-4810-a0ae-98d90e99b889' ||
    env.RAILWAY_ENVIRONMENT_ID!=='f147765c-61a7-4cf6-a871-04572a020ef7' ||
    env.REGULAR27_WELCOME_GUIDE_REVIEWED!=='true' ||
    (value==='paid' && (!/^[a-f0-9]{64}$/.test(env.REGULAR27_LINK_DB_PASSWORD||'') ||
      !/^[A-F0-9]{64}$/.test(env.REGULAR27_LINK_DB_PIN||''))))
    throw Error('LINK_PAID_TARGET')
  return value
}
function connection(env){
  if(mode(env)!=='paid')throw Error('LINK_PAID_DISABLED')
  return 'postgresql://'+user+':'+env.REGULAR27_LINK_DB_PASSWORD+'@'+host+':5432/'+database+
    '?sslmode=verify-ca&uselibpqcompat=true&sslrootcert=%2Ftmp%2Foperon-qa-root.pem'
}
// Read the public certificate on Railway's private network without sending
// any login information. The operator pins it before authenticating remotely.
async function probe(env){
  if(mode(env)==='socket')return
  const socket=tls.connect({host,port:5432,servername:host,ALPNProtocols:['postgresql'],
    rejectUnauthorized:false,signal:AbortSignal.timeout(8000)})
  try{
    await once(socket,'secureConnect')
    const peer=socket.getPeerCertificate(true)
    const pin=peer?.fingerprint256?.replaceAll(':','')
    if(socket.alpnProtocol!=='postgresql'||!/^[A-F0-9]{64}$/.test(pin||''))throw Error('LINK_PAID_TLS')
    if(mode(env)==='paid' && pin!==env.REGULAR27_LINK_DB_PIN)throw Error('LINK_PAID_TLS_CHANGED')
    // The template sends its own CA after its leaf. Trust that chain only
    // after matching the pinned leaf for the dedicated database.
    let root=peer
    for(let n=0;n<5 && root.issuerCertificate && root.issuerCertificate!==root;n++)root=root.issuerCertificate
    const ca=new (require('node:crypto').X509Certificate)(root.raw)
    if(!ca.ca)throw Error('LINK_PAID_CA')
    require('node:fs').writeFileSync('/tmp/operon-qa-root.pem',ca.toString(),{mode:0o600})
    console.log('LINK_CHECK_DB_CERT '+pin)
  }finally{socket.destroy()}
}
module.exports={mode,connection,probe,database,user,sheet}
