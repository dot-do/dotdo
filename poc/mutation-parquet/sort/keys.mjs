// Standalone Snippet candidate. Only reorder the keys provided in one page.
// No document values, bindings, persistence, subrequests or global merge.
export default {
  async fetch(request) {
    if (!request.body) return new Response(null, { status: 400 })
    const reader = request.body.getReader(), buffer = new Uint8Array(16384)
    let size = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (size + value.length > buffer.length) {
        await reader.cancel()
        return new Response(null, { status: 413 })
      }
      buffer.set(value, size)
      size += value.length
    }
    const keys = await new Response(buffer.subarray(0, size)).json().catch(() => null)
    if (!Array.isArray(keys) || keys.length > 128 || !keys.every(key =>
      Array.isArray(key) && key.length === 3 && typeof key[0] === 'string' && /^[\w:-]{1,64}$/.test(key[0]) &&
      Number.isSafeInteger(key[1]) && key[1] >= 0 && Number.isSafeInteger(key[2]) && key[2] > 0)) {
      return new Response(null, { status: 400 })
    }
    const indices = keys.map((_, i) => i)
    return Response.json(indices.sort((i, j) => {
      const a = keys[i], b = keys[j]
      return a[0] === b[0] ? b[1] - a[1] || b[2] - a[2] : a[0] < b[0] ? -1 : 1
    }))
  },
}
