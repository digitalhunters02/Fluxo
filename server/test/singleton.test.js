// Trava das tarefas periódicas (singleton.js) na troca de versão: o container novo sobe ANTES de o velho
// sair. Defeito de 25/12/2026: o novo tentava uma vez só, e as tarefas ficavam desligadas para sempre.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { soUmaInstancia, quandoForUnica } from '../src/singleton.js';

const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxo-trava-'));
test.after(() => fs.rmSync(pasta, { recursive: true, force: true }));

test('o processo novo espera o velho sair e então assume, uma vez só', async () => {
  const arq = path.join(pasta, 'a.lock');
  const velho = soUmaInstancia(arq);
  assert.equal(velho.dono, true);
  let ligou = 0, trava;
  const novo = quandoForUnica(arq, (t) => { ligou += 1; trava = t; }, { cadaMs: 20 });
  await espera(100);
  assert.equal(ligou, 0, 'com o velho vivo, nada roda em dobro');
  velho.soltar();
  await espera(150);
  assert.equal(ligou, 1, 'DEFEITO ANTIGO: ninguém assumia depois que o velho saía');
  velho.soltar(); // mesmo pid (no Docker todos são o pid 1): o velho não pode apagar a trava do novo
  assert.ok(fs.existsSync(arq));
  novo.parar(); trava.soltar();
  assert.equal(fs.existsSync(arq), false);
});

test('trava deixada por processo morto (formato antigo, sem id) é tomada depois de 15 minutos', () => {
  const arq = path.join(pasta, 'b.lock');
  fs.writeFileSync(arq, JSON.stringify({ pid: process.pid, at: 'x' }));
  assert.equal(soUmaInstancia(arq).dono, false);
  const antes = new Date(Date.now() - 16 * 60 * 1000);
  fs.utimesSync(arq, antes, antes);
  const t = soUmaInstancia(arq);
  assert.equal(t.dono, true);
  t.soltar();
});
