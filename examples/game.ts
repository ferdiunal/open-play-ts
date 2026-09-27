/** Oyun/client-key örneği; server key oyun build'ine gömülmez. Ağ yalnız fonksiyon çağrısında. */
import { CrxClient } from '../src/index.js';
/** Mevcut karakteri okur ve izinli set_flag komutunu idempotent gönderir. */
export async function markTutorialSeen(baseUrl: string, clientApiKey: string, characterId: string, signal?: AbortSignal): Promise<bigint> {
  const sdk = new CrxClient({baseUrl,apiKey:clientApiKey});
  const options = signal === undefined ? {} : {signal};
  const character = await sdk.getCharacter({path:{id:characterId}}, options);
  const result = await sdk.executeCommand({path:{id:character.id},body:{type:'set_flag',key:'tutorial_seen',value:true},headers:{'Idempotency-Key':crypto.randomUUID(),'If-Match':character.version.toString()}}, options);
  return result.version;
}
