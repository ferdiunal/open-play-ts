/** Güvenilir backend örneği; server key yalnız backend config'ten gelir, loglanmaz. */
import { CrxClient, CrxError } from '../src/index.js';
/** Beklenen version ve çağıranın kalıcı request key'iyle XP komutu gönderir. */
export async function grantXp(baseUrl: string, serverApiKey: string, characterId: string, amount: bigint, requestKey: string): Promise<bigint> {
  const client = new CrxClient({baseUrl,apiKey:serverApiKey});
  const current = await client.getCharacter({path:{id:characterId}});
  try {
    const response = await client.executeCommand({path:{id:characterId},body:{type:'add_xp',amount},headers:{'Idempotency-Key':requestKey,'If-Match':current.version.toString()}});
    return response.version;
  } catch (error) {
    if (error instanceof CrxError && (error.status === 409 || error.status === 422)) {
      // Çakışmayı uygulama uzlaştırır; yeni request key ile kör retry yapılmaz.
      throw error;
    }
    throw error;
  }
}
