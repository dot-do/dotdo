// Makes the Test bearer keys. The keys go to a private file. Standard output has only
// their hashes, in the form the Worker secret ACCOUNT_KEYS takes:
//   node test/account/keys.ts <url> | wrangler secret put ACCOUNT_KEYS --config src/account/wrangler.jsonc
import {randomBytes} from 'node:crypto'
import {mkdir, writeFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {sha256} from 'digital-objects/durable-contract'

const roster={
  'check-a':{role:'operate',tenants:['check-a']},
  'check-b':{role:'operate',tenants:['check-b']},
  platform:{role:'manage',tenants:['studio']},
  payments:{role:'manage',tenants:['studio']},
  startups:{role:'use',tenants:['studio']},
}
const [url,path=join(homedir(),'.config/dotdo-test/accounts.json')]=process.argv.slice(2)
if (!url) throw Error('usage: keys.ts <url> [path]')
const keys=Object.fromEntries(Object.keys(roster).map(name=>[name,randomBytes(32).toString('hex')]))
await mkdir(join(path,'..'),{recursive:true,mode:0o700})
// Never replace keys that someone may be using.
await writeFile(path,JSON.stringify({url,env:'test',roster,keys},null,2)+'\n',{flag:'wx',mode:0o600})
process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(roster).map(([name,grant])=>[sha256(keys[name]),{caller:name,...grant}]))))
