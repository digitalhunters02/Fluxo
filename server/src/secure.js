// Criptografia em repouso para segredos (SSN/EIN, access_token do Plaid, conta de depósito, 2FA).
// AES-256-GCM, chave vinda de FLUXO_ENCRYPTION_KEY.
//
// EM PRODUÇÃO A CHAVE É OBRIGATÓRIA (desde 24/12/2026). Antes, sem ela, o código gerava uma chave
// aleatória e a GUARDAVA NA TABELA settings — ou seja, dentro do MESMO arquivo SQLite que ela
// deveria proteger. Quem copiasse o .db levava junto a chave para abrir tudo, e o backup, que é
// cifrado de propósito para não levar a chave, voltaria a levá-la dentro do banco.
// Fora de produção a reserva continua, para `npm test` e desenvolvimento não precisarem de chave.
//
// Medido em 24/12/2026 no servidor de produção: nenhum `settings.enc_key` existe no fluxo.db, no
// control.db nem nos 5 bancos de empresa — a variável sempre esteve lá e a reserva nunca entrou em
// ação. Isto fecha a porta antes de alguém passar por ela.
import crypto from 'node:crypto';
import { getSetting, setSetting } from './db.js';

const emProducao = () => process.env.NODE_ENV === 'production';

function key() {
  const env = process.env.FLUXO_ENCRYPTION_KEY;
  if (env) return crypto.scryptSync(env, 'fluxo-secrets-v1', 32);
  if (emProducao()) {
    throw new Error('FLUXO_ENCRYPTION_KEY não está definida. Em produção a chave de criptografia nunca é gerada sozinha nem guardada dentro do banco.');
  }
  let k = getSetting('enc_key', '');
  if (!k) { k = crypto.randomBytes(32).toString('hex'); setSetting('enc_key', k); }
  return Buffer.from(k, 'hex');
}

/** Para o /healthz e para a subida: dá para cifrar/decifrar agora? */
export const encryptionReady = () => !!process.env.FLUXO_ENCRYPTION_KEY || !emProducao();

export function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

export function decrypt(blob) {
  const [v, iv, tag, data] = String(blob).split(':');
  if (v !== 'v1') throw new Error('Unsupported secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}
