import {compactServing} from '../preview/compact.ts'
import {local} from '../src/local.ts'
import {sha256} from 'digital-objects/durable-contract'
import {validateDefinition, type Space} from '../src/definition.ts'
export const posters: Space = {tenant:'shop',env:'dev',ns:'prints.example/gallery',branch:'main',variant:'control',
  owners:['posters'],order:'strict'}

export async function start(dir: string, spaces=[posters], granted=spaces, intake:'scan'|'checkpoint'|'compact'='scan') {
  const token = crypto.randomUUID()
  const admin = crypto.randomUUID()
  const read = crypto.randomUUID()
  const definition = validateDefinition({...(intake==='compact'?compactServing:{intake}),spaces,expires:Date.now()+600000,
    principals:[
      {actor:'clerk',session:'store',hash:sha256(token),scopes:granted,write:true,operate:true},
      {actor:'ops',session:'control',hash:sha256(admin),scopes:spaces,write:true,operate:true},
      {actor:'reader',session:'test',hash:sha256(read),scopes:granted,write:false,operate:false}
    ]})
  return {...await local(dir,definition,0,true),token,admin,read}
}
