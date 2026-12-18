// Linked by cloud.test.ts in place of access.ts. This account value cannot
// match any real account. The test replaces all fetch calls as well.
export async function session() {
  return { account:'offline',token:'simulated-control' }
}
export async function credentials() {
  return { access_key_id:'simulated-key',secret_access_key:'simulated-secret' }
}
