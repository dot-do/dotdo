// Install only on a dedicated HTTPS hostname and exact path, with cache bypass.
// A new, header-free GET from the DO carries no business identifiers.
export default {
  async fetch(request) {
    const {pathname,search}=new URL(request.url)
    if(request.method!=='GET' || pathname!=='/v1/colo' || search)
      return new Response(null,{status:404})
    const colo=request.cf?.colo
    const headers={'cache-control':'private, no-store'}
    if(typeof colo!=='string' || !/^[A-Z]{3}$/.test(colo))return new Response(null,{status:503,headers})
    return Response.json({colo},{headers})
  }
}
