import { isAdminAuthed } from '../admin-auth'
import { withAutomationClient } from '../daechion/database'
import { getOperonCatalog } from './operon'
import { requestRoomCheck } from './operon-readiness'
import type { SalePorts } from './operon-http'

export function salePorts():SalePorts {
  return {
    enabled:process.env.REGULAR27_ADMIN_ENABLED==='true',
    allowHiddenStaff:process.env.REGULAR27_STAFF_HIDDEN_ENABLED==='true',
    publicEnabled:process.env.REGULAR27_PUBLIC_ENABLED==='true',
    intakeEnabled:process.env.REGULAR27_INTAKE_ENABLED==='true',
    origin:process.env.REGULAR27_ORIGIN ?? '',
    run:withAutomationClient,
    authed:isAdminAuthed,
    catalog:()=>getOperonCatalog(process.env),
    discordCheck:(revision,productId)=>requestRoomCheck(revision,fetch,productId),
  }
}
