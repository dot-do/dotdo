// Independent physical replay. The oracle does not call the candidate
// decoder, use its index cache or accept a directory as an authority.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,readdirSync,lstatSync} from 'node:fs'
import {join} from 'node:path'

export function verifyCopy(dir:string,expected:Map<string,Buffer>) {
  const seen=new Set<string>()
  let physical=0,bodyBytes=0,files=0
  for(const name of readdirSync(dir)) {
    if(/^\.[a-f0-9-]{36}\.tmp$/.test(name)) continue
    const path=join(dir,name)
    const stat=lstatSync(path)
    assert(stat.isFile() && stat.size>0 && stat.size<=16<<20)
    const bytes=readFileSync(path)
    physical+=bytes.length
    files++
    const hash=createHash('sha256').update(bytes).digest('hex')
    const pieces:string[]=[]
    let start=0
    if(name===hash+'.pack') {
      start=bytes.indexOf(10)+1
      assert(start>0 && start<=16384 && bytes.length-start<=1048576)
      const header=JSON.parse(bytes.subarray(0,start).toString())
      assert(header.length===2 && header[0]===1 && Array.isArray(header[1]))
      assert(header[1].length>0 && header[1].length<=128)
      for(const entry of header[1]) {
        assert(Array.isArray(entry) && entry.length===2 && expected.has(entry[0]) && !pieces.includes(entry[0]))
        assert.equal(entry[1],expected.get(entry[0])!.length)
        pieces.push(entry[0])
      }
    } else {
      assert.equal(name,hash+'.ndjson')
      pieces.push(name)
    }
    for(const key of pieces) {
      const original=expected.get(key)
      assert(original && createHash('sha256').update(original).digest('hex')+'.ndjson'===key)
      assert(bytes.subarray(start,start+original.length).equals(original))
      start+=original.length
      bodyBytes+=original.length
      seen.add(key)
    }
    assert.equal(start,bytes.length)
    assert(files<=8192 && bodyBytes<=16<<20)
  }
  assert.equal(seen.size,expected.size)
  return {files,physical,bodyBytes}
}
