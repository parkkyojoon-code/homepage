/* eslint-disable @typescript-eslint/no-require-imports -- Disposable Railway service. */
'use strict'
const {dbName,sheetId}=require('./seed.cjs')
const paid=require('./paid.cjs')

function settings(env) {
  // Only a Railway-generated preview hostname is valid. Never inherit the
  // homepage's DB, roster, published origin, switches or workers.
  const domain=env.RAILWAY_PUBLIC_DOMAIN
  if (!/^[a-z0-9-]+\.up\.railway\.app$/.test(domain) ||
      env.RAILWAY_SERVICE_NAME!=='regular27-link-check') throw Error('LINK_CHECK_SERVICE')
  const online=paid.mode(env)==='paid'
  return {
    REGULAR27_ORIGIN:'https://'+domain,
    REGULAR27_DATABASE_NAME:online?paid.database:dbName,REGULAR27_SHEET_ID:online?paid.sheet:sheetId,
    DAECHION_DATABASE_URL:online?paid.connection(env):'postgresql://postgres@localhost:5432/'+dbName+'?host=%2Ftmp',
    REGULAR27_DISCORD_LOGIN_ONLY:'true',REGULAR27_DISCORD_ENABLED:'true',
    REGULAR27_DISCORD_RECOVERY_ENABLED:'true',REGULAR27_DISCORD_REISSUE_ENABLED:'true',
    REGULAR27_FOLLOWUP_ENABLED:'true',
  }
}
module.exports={settings}
