// Imposto estadual da folha. Utah é o primeiro estado com a tabela oficial; os outros continuam com a porcentagem fixa
// do funcionário (campo "state_pct"), como antes.
//
// UTAH — Publication 14 (Rev. 04/26), "Utah Withholding Schedules" (tax.utah.gov/forms-pubs/pubs/pub-14):
//   1. salário tributável de Utah (= o mesmo sujeito ao imposto federal retido; nada é descontado pelo W-4)
//   2. linha 1 × 4,45%
//   3. "base allowance" do período
//   4. linha 1 menos o limite do período (nunca menos que 0)
//   5. linha 4 × 1,3%
//   6. linha 3 menos linha 5 (nunca menos que 0)
//   7. imposto = linha 2 menos linha 6 (nunca menos que 0)
// Os exemplos da publicação arredondam cada linha para dólares inteiros; fazemos igual (os testes usam os exemplos 1, 2 e 3).
// Só existem as tabelas "Single" e "Married" (pelo estado civil do W-4 federal): "chefe de família" usa a de solteiro.
//
// Seguro-desemprego de Utah (DWS): o teto anual de salário tributável vem de jobs.utah.gov (2026: US$ 50.700; 2027: US$ 52.700).
// A alíquota de cada empresa vem do aviso da DWS (empresa nova recebe a média do ramo): a empresa digita em Configurações.
import { getSetting } from './db.js';

export const UTAH = {
  source: 'Utah State Tax Commission, Publication 14 (Rev. 04/26)',
  rate: 0.0445, phaseOut: 0.013,
  // [base allowance, limite] em dólares, por tabela e período (schedules 1–4 da Pub. 14)
  schedules: {
    weekly: { single: [9, 180], married: [19, 360] },
    biweekly: { single: [19, 360], married: [37, 719] },
    semimonthly: { single: [20, 390], married: [40, 779] },
    monthly: { single: [40, 779], married: [81, 1558] },
  },
};
/** Teto anual do seguro-desemprego de Utah, em centavos, por ano. */
export const UTAH_UI_WAGE_BASE = { 2026: 5_070_000, 2027: 5_270_000 };
export const utahUiBase = (year) => UTAH_UI_WAGE_BASE[Number(year)] ?? UTAH_UI_WAGE_BASE[Math.max(...Object.keys(UTAH_UI_WAGE_BASE).map(Number))];

/** Linhas 1 a 7 da Pub. 14 (em dólares inteiros, como nos exemplos). `wagesCents` = salário tributável do período. */
export function utahLines(wagesCents, frequency, status) {
  const sch = UTAH.schedules[frequency]?.[status === 'married' ? 'married' : 'single'];
  if (!sch) throw new Error(`No Utah schedule for ${frequency}`);
  const [allowance, threshold] = sch;
  const l1 = Math.max(0, wagesCents) / 100;
  const l2 = Math.round(l1 * UTAH.rate);
  const l4 = Math.max(0, l1 - threshold);
  const l5 = Math.round(l4 * UTAH.phaseOut);
  const l6 = Math.max(0, allowance - l5);
  const l7 = Math.max(0, l2 - l6);
  return { l1, l2, l3: allowance, l4, l5, l6, l7 };
}
/** Imposto de Utah retido no período, em centavos. */
export const utahWithholding = (wagesCents, frequency, status) => utahLines(wagesCents, frequency, status).l7 * 100;

/** Estado onde o funcionário trabalha: o do cadastro dele ou, sem ele, o da empresa (Configurações da folha). */
export const workStateOf = (emp) => String(emp?.work_state || getSetting('employer_state', '') || '').toUpperCase();
/** Estados com tabela oficial no Fluxo. */
export const OFFICIAL_STATES = ['UT'];
export const hasOfficialTable = (st) => OFFICIAL_STATES.includes(String(st || '').toUpperCase());

/** Imposto estadual do período (centavos). Utah pela tabela; outros estados pela porcentagem do cadastro. */
export function stateWithholding(emp, wagesCents) {
  const st = workStateOf(emp);
  if (st === 'UT') return { amount: utahWithholding(wagesCents, emp.frequency, emp.filing_status), state: 'UT', method: 'table' };
  return { amount: Math.round((wagesCents * (emp.state_pct || 0)) / 100), state: st, method: 'percent' };
}
