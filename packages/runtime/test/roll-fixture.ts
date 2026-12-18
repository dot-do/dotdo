import {readRoll} from '../src/roll.ts'

export default {
  async fetch(req:Request) {
    const query=new URL(req.url).searchParams
    try {
      const {text,bytes}=await readRoll(req.body!,query.get('gzip')==='1',Number(query.get('max')),Number(query.get('stored')))
      return new Response(text,{headers:{'x-size':String(bytes)}})
    } catch(error) { return new Response(String(error),{status:422}) }
  }
}
