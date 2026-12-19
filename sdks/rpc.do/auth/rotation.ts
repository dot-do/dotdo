import type { ITokenStore, StoredTokens } from './token-store'

// rpc.do and rpc.do/auth are built separately. Share the key even when a
// caller imports the refresh function and its consumer from different entries.
export const savedBy = Symbol.for('rpc.do.auth.rotation.savedBy')

export async function saveRotation(
  store: ITokenStore,
  previous: Pick<StoredTokens, 'refresh_token' | 'client_id'>,
  response: { access_token: string; refresh_token?: string; expires_in: number; client_id?: string }
): Promise<void> {
  if (Reflect.get(response, savedBy) === store) return
  const rotated: StoredTokens = {
    access_token: response.access_token,
    refresh_token: response.refresh_token ?? previous.refresh_token,
    expires_at: Date.now() + response.expires_in * 1000,
  }
  const clientId = response.client_id ?? previous.client_id
  if (clientId) rotated.client_id = clientId
  await store.saveTokens(rotated)
}
