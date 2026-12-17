// The test harness statically compiles a fixed fixture into this short-lived Worker.
declare const BATCH: Record<string,string|number>[]
export default {
  async fetch(request:Request,env:{EVENTS:{send(rows:typeof BATCH):Promise<void>}}){
    if(new URL(request.url).pathname!=='/send')return new Response(null,{status:404})
    const started=Date.now()
    await env.EVENTS.send(BATCH)
    return Response.json({started,ackMs:Date.now()-started,count:BATCH.length})
  }
}
