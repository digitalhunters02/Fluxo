// Trava de exclusão mútua DENTRO do processo, por chave (normalmente a empresa).
//
// Por que não é advisory lock de banco, como no Rex: o Fluxo é SQLite, e o SQLite não tem isso. O
// que ele tem é `BEGIN IMMEDIATE` (ver db.js `tx`), que serializa a ESCRITA — mas a escrita não é o
// problema aqui. O problema é a sequência "confere o limite → fala com a Plaid (segundos) → grava":
// entre a conferência e a gravação cabem outras requisições inteiras, e as duas leem "ainda cabe".
//
// Isto só vale com UMA instância do servidor, e é por isso que `index.js` exige a trava de arquivo
// de instância única (`soUmaInstancia`): com dois processos, cada um teria a sua fila e a conta
// furaria o teto do mesmo jeito.
const filas = new Map();

/**
 * Roda `fn` depois de quem já está na fila dessa chave. Diferente do Rex, aqui ESPERA em vez de
 * recusar: a fila é curta (ligar banco é coisa de clique humano) e devolver "tente de novo" numa
 * tela onde a pessoa acabou de digitar a senha do banco seria pior do que esperar dois segundos.
 */
export function withLock(chave, fn) {
  const k = String(chave || '_unico');
  const anterior = filas.get(k) || Promise.resolve();
  // `.then(fn, fn)`: a falha de quem veio antes não pode travar a fila para sempre.
  const minha = anterior.then(() => fn(), () => fn());
  // A fila guarda uma promessa que NUNCA rejeita, senão um erro vira unhandledRejection aqui dentro.
  filas.set(k, minha.then(() => {}, () => {}));
  minha.finally(() => { if (filas.get(k) && anterior !== filas.get(k) && filas.size > 500) filas.delete(k); }).catch(() => {});
  return minha;
}

export const _filas = filas; // só para teste
