// Trava de arquivo: garante que as tarefas periódicas (`setInterval` em index.js) rodem em UM
// processo só.
//
// Por que: o Fluxo manda e-mail, gera fatura recorrente, faz backup e sincroniza banco nessas
// tarefas. Com dois processos — dois containers durante um deploy, ou alguém que subiu o servidor
// duas vezes sem perceber — tudo isso acontece em DOBRO: o cliente recebe a mesma fatura duas
// vezes, e o banco é sincronizado duas vezes (o que a Plaid cobra do dono).
//
// O que ela NÃO faz: impedir o segundo processo de atender requisições HTTP. Atender em dois é
// inofensivo e até desejável; o que não pode é tarefa de fundo em dois.
//
// Como sobrevive a uma queda: o dono da trava regrava a data do arquivo (batida) a cada 5 minutos.
// Se o arquivo está parado há mais de 15 minutos, o processo que o criou morreu sem soltar, e o
// próximo toma a trava. Sem essa parte, um `kill -9` deixaria o Fluxo sem tarefa nenhuma para
// sempre — e ninguém perceberia, porque o app continuaria respondendo normalmente.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

const BATIDA_MS = 5 * 60 * 1000;
const VELHO_MS = 15 * 60 * 1000;
const TENTAR_MS = 30 * 1000;

// Quem é o dono, por um código sorteado e não pelo pid: dentro do Docker todo servidor é o pid 1, e
// comparando pid o container velho e o novo se achavam o MESMO dono.
const lerDono = (arquivo) => { try { return JSON.parse(fs.readFileSync(arquivo, 'utf8')); } catch { return {}; } };

/**
 * Tenta pegar a trava. Devolve { dono: true, soltar() } ou { dono: false, motivo }.
 * @param {string} arquivo caminho do arquivo de trava
 */
export function soUmaInstancia(arquivo, { agora = () => Date.now() } = {}) {
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  const id = crypto.randomUUID();
  const conteudo = () => JSON.stringify({ id, pid: process.pid, at: new Date(agora()).toISOString() });

  const tentar = () => {
    try {
      fs.writeFileSync(arquivo, conteudo(), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let st;
      try { st = fs.statSync(arquivo); } catch { return tentar(); } // sumiu entre o erro e o stat
      if (agora() - st.mtimeMs <= VELHO_MS) return false; // alguém vivo está com ela
      // Trava velha: o dono morreu sem soltar. Substitui por um arquivo novo, de forma atômica, para
      // dois processos não acharem os dois que tomaram.
      const meu = `${arquivo}.${id}`;
      fs.writeFileSync(meu, conteudo(), { mode: 0o600 });
      try { fs.renameSync(meu, arquivo); } catch { fs.rmSync(meu, { force: true }); return false; }
      // Confere que o arquivo que ficou é o MEU (dois processos podem ter renomeado quase juntos).
      return lerDono(arquivo).id === id;
    }
  };

  if (!tentar()) {
    return { dono: false, motivo: `outro processo (pid ${lerDono(arquivo).pid ?? '?'}) já cuida das tarefas periódicas` };
  }

  const batida = setInterval(() => {
    try { fs.writeFileSync(arquivo, conteudo(), { mode: 0o600 }); } catch (e) { console.error('trava de instância: não consegui bater o ponto:', e.message); }
  }, BATIDA_MS);
  batida.unref?.();

  const soltar = () => {
    clearInterval(batida);
    try {
      // Só apaga se ainda for minha: se outro já tomou (trava velha), apagar tiraria a dele.
      if (lerDono(arquivo).id === id) fs.rmSync(arquivo, { force: true });
    } catch { /* já não existe */ }
  };
  process.once('exit', soltar);
  for (const sinal of ['SIGINT', 'SIGTERM']) process.once(sinal, () => { soltar(); process.exit(0); });

  return { dono: true, soltar };
}

/**
 * Chama `iniciar()` UMA vez, quando este processo virar o dono da trava: já, ou assim que o outro sair.
 *
 * Insistir é obrigatório. A troca de versão no Coolify sobe o container NOVO antes de desligar o
 * velho: o novo sempre encontra a trava ocupada. Tentando só na subida, o velho saía em seguida e
 * NINGUÉM mais cuidava das tarefas — sem fatura recorrente, sem backup e sem banco até o próximo
 * reinício, com o app respondendo normalmente.
 */
export function quandoForUnica(arquivo, iniciar, { cadaMs = TENTAR_MS } = {}) {
  let timer = null, avisou = false;
  const tentar = () => {
    let trava;
    try { trava = soUmaInstancia(arquivo); } catch (e) { trava = { dono: false, motivo: e.message }; }
    if (trava.dono) {
      if (timer) clearInterval(timer);
      console.log('tarefas periódicas: LIGADAS neste processo.');
      iniciar(trava);
      return;
    }
    if (!avisou) { avisou = true; console.log(`tarefas periódicas: esperando a vez (${trava.motivo}). O app atende requisições normalmente.`); }
    if (!timer) { timer = setInterval(tentar, cadaMs); timer.unref?.(); }
  };
  tentar();
  return { parar: () => { if (timer) clearInterval(timer); } };
}
