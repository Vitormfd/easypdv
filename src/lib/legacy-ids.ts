// src/lib/legacy-ids.ts
/**
 * Registros com código interno antigo.
 *
 * Até abril de 2026 o sistema criava produtos, clientes e vendas com um código
 * curto (ex.: "mnw6aoehiiukk3"), que o servidor não aceita: lá o código é um
 * UUID. Muitos desses registros nunca chegaram ao servidor; alguns chegaram
 * com outro código, gerado lá.
 *
 * Este módulo decide, para cada registro que só existe neste computador:
 *   - se ele é cópia de um registro que já está no servidor (unifica com o de
 *     lá, sem enviar de novo), ou
 *   - se precisa de um código novo (UUID) para poder ser enviado.
 * As regras são conservadoras: na dúvida, o registro é enviado.
 */
import type { Customer, DebtPayment, Product, Sale, SaleAdjustment } from '@/types/pdv';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Registros que não são produtos de verdade (itens de fiado manual e saldo importado). */
const SYNTHETIC_PRODUCT_IDS = new Set(['manual_debt', 'import']);

/** Diferença máxima de horário para considerar duas vendas (ou pagamentos) o mesmo registro. */
const SAME_RECORD_WINDOW_MS = 2 * 60 * 1000;

export function isUuid(id: string | null | undefined): boolean {
  return !!id && UUID_REGEX.test(id);
}

/**
 * Formatos de código gerados pelas versões antigas: data + sorteio em base 36,
 * juntos ("mnw6aoehiiukk3") ou separados por hífen ("mnw6aoeh-k3j2l1x9q0").
 */
const LEGACY_ID_PATTERNS = [/^[0-9a-z]{9,16}$/, /^[0-9a-z]{7,9}-[0-9a-z]{4,12}$/];

export function isLegacyId(id: string | null | undefined): boolean {
  return !!id && !SYNTHETIC_PRODUCT_IDS.has(id) && !isUuid(id) && LEGACY_ID_PATTERNS.some((re) => re.test(id));
}

export function newUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // Sem crypto.randomUUID (navegador muito antigo): UUID v4 com Math.random.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/**
 * Troca os códigos antigos pelos novos em qualquer lugar de um valor JSON:
 * valores de texto iguais a um código antigo e chaves de objeto (ex.:
 * variações de estoque por produto). Só troca valores idênticos, nunca
 * pedaços de texto.
 */
export function remapDeep<T>(value: T, idMap: ReadonlyMap<string, string>): { value: T; changed: boolean } {
  let changed = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const next = idMap.get(v);
      if (next !== undefined) {
        changed = true;
        return next;
      }
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(v as Record<string, unknown>)) {
        const nextKey = idMap.get(key);
        if (nextKey !== undefined) changed = true;
        out[nextKey ?? key] = walk(inner);
      }
      return out;
    }
    return v;
  };
  const result = walk(value) as T;
  return { value: changed ? result : value, changed };
}

const norm = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase();
const digits = (s: string | null | undefined) => String(s ?? '').replace(/\D/g, '');

/** Nome sem acento, maiúscula e espaços repetidos, para comparar. */
export function normalizeName(s: string | null | undefined): string {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const sameName = (a: string | null | undefined, b: string | null | undefined) => normalizeName(a) === normalizeName(b);
const time = (iso: string) => {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : NaN;
};

export interface CandidateIds {
  products: string[];
  customers: string[];
  sales: string[];
  debtPayments: string[];
  adjustments: string[];
}

export interface PlanInput {
  products: Product[];
  customers: Customer[];
  sales: Sale[];
  debtPayments: DebtPayment[];
  adjustments: SaleAdjustment[];
  /** Registros que só existem neste computador (os demais estão no servidor). */
  candidates: CandidateIds;
}

export interface LegacyPlan {
  /** Código antigo → código que passa a valer (do servidor ou novo). */
  idMap: Map<string, string>;
  /** Cópias de registros que já estão no servidor: saem deste computador. */
  drop: CandidateIds;
  /** O que fica para enviar, já com os códigos novos. */
  send: CandidateIds;
  /** Produtos sem código de produto, que recebem um código novo. */
  newProductCodes: Map<string, string>;
}

/**
 * Monta o plano para os registros que só existem neste computador.
 * `generateCode` cria um código de produto que ainda não está em uso.
 */
export function planLegacyRecords(input: PlanInput, generateCode: (used: Set<string>) => string): LegacyPlan {
  const idMap = new Map<string, string>();
  const drop: CandidateIds = { products: [], customers: [], sales: [], debtPayments: [], adjustments: [] };
  const send: CandidateIds = { products: [], customers: [], sales: [], debtPayments: [], adjustments: [] };
  const newProductCodes = new Map<string, string>();
  const set = (ids: string[]) => new Set(ids);
  const cand = {
    products: set(input.candidates.products),
    customers: set(input.candidates.customers),
    sales: set(input.candidates.sales),
    debtPayments: set(input.candidates.debtPayments),
    adjustments: set(input.candidates.adjustments),
  };
  const mapped = (id: string | undefined) => (id ? idMap.get(id) ?? id : id);
  const keepOrRename = (id: string, list: string[]) => {
    if (isLegacyId(id)) {
      const next = newUuid();
      idMap.set(id, next);
      list.push(next);
    } else {
      list.push(id);
    }
  };

  // Produtos: o código do produto é único por loja no servidor. Só é cópia
  // quando o código e o nome batem; código igual com nome diferente é outro
  // produto, que recebe um código novo.
  const usedCodes = new Set(input.products.map((p) => norm(p.code)).filter(Boolean));
  const productByCode = new Map<string, { id: string; name: string }>();
  for (const p of input.products) {
    if (!cand.products.has(p.id) && norm(p.code)) productByCode.set(norm(p.code), { id: p.id, name: p.name });
  }
  const freshCode = (productId: string) => {
    const fresh = generateCode(usedCodes);
    usedCodes.add(norm(fresh));
    newProductCodes.set(productId, fresh);
    return norm(fresh);
  };
  for (const p of input.products) {
    if (!cand.products.has(p.id)) continue;
    let code = norm(p.code) || freshCode(p.id);
    const twin = productByCode.get(code);
    if (twin && twin.id !== p.id) {
      if (sameName(twin.name, p.name)) {
        idMap.set(p.id, twin.id);
        drop.products.push(p.id);
        continue;
      }
      code = freshCode(p.id);
    }
    keepOrRename(p.id, send.products);
    productByCode.set(code, { id: mapped(p.id)!, name: p.name });
  }

  // Clientes: CPF é único por loja. Nome igual só unifica registros antigos,
  // e só quando o telefone também bate (ou um dos dois não tem telefone).
  const serverCustomers = input.customers.filter((c) => !cand.customers.has(c.id));
  const byCpf = new Map<string, string>();
  for (const c of serverCustomers) if (digits(c.cpf)) byCpf.set(digits(c.cpf), c.id);
  const chosen: Customer[] = [...serverCustomers];
  for (const c of input.customers) {
    if (!cand.customers.has(c.id)) continue;
    const cpf = digits(c.cpf);
    let twin = cpf ? byCpf.get(cpf) : undefined;
    if (!twin && isLegacyId(c.id)) {
      const phone = digits(c.phone);
      twin = chosen.find((o) => norm(o.name) === norm(c.name)
        && (!phone || !digits(o.phone) || digits(o.phone) === phone))?.id;
    }
    if (twin && twin !== c.id) {
      idMap.set(c.id, mapped(twin)!);
      drop.customers.push(c.id);
      continue;
    }
    keepOrRename(c.id, send.customers);
    const finalId = mapped(c.id)!;
    if (cpf) byCpf.set(cpf, finalId);
    chosen.push({ ...c, id: finalId });
  }

  // Vendas: só as de código antigo podem ter uma cópia no servidor (a versão
  // antiga gravava a venda lá com outro código). Mesma hora (até 2 min),
  // mesmo valor e mesmo cliente.
  const serverSales = input.sales.filter((s) => !cand.sales.has(s.id));
  const usedTwins = new Set<string>();
  for (const s of input.sales) {
    if (!cand.sales.has(s.id)) continue;
    if (isLegacyId(s.id)) {
      const t = time(s.createdAt);
      const customer = mapped(s.customerId) ?? '';
      const twin = serverSales.find((o) => !usedTwins.has(o.id)
        && !!o.isDebtPayment === !!s.isDebtPayment
        && Math.abs(Number(o.total) - Number(s.total)) < 0.01
        && Math.abs(time(o.createdAt) - t) <= SAME_RECORD_WINDOW_MS
        && (o.customerId ?? '') === customer);
      if (twin) {
        usedTwins.add(twin.id);
        idMap.set(s.id, twin.id);
        drop.sales.push(s.id);
        continue;
      }
    }
    keepOrRename(s.id, send.sales);
  }

  // Edições de venda e recebimentos de fiado: mesma lógica.
  const serverAdjustments = input.adjustments.filter((a) => !cand.adjustments.has(a.id));
  for (const a of input.adjustments) {
    if (!cand.adjustments.has(a.id)) continue;
    if (isLegacyId(a.id)) {
      const t = time(a.createdAt);
      const twin = serverAdjustments.find((o) => !usedTwins.has(o.id)
        && o.saleId === mapped(a.saleId)
        && Math.abs(Number(o.newTotal) - Number(a.newTotal)) < 0.01
        && Math.abs(time(o.createdAt) - t) <= SAME_RECORD_WINDOW_MS);
      if (twin) {
        usedTwins.add(twin.id);
        idMap.set(a.id, twin.id);
        drop.adjustments.push(a.id);
        continue;
      }
    }
    keepOrRename(a.id, send.adjustments);
  }

  const serverPayments = input.debtPayments.filter((p) => !cand.debtPayments.has(p.id));
  for (const p of input.debtPayments) {
    if (!cand.debtPayments.has(p.id)) continue;
    if (isLegacyId(p.id)) {
      const t = time(p.createdAt);
      const twin = serverPayments.find((o) => !usedTwins.has(o.id)
        && o.customerId === mapped(p.customerId)
        && Math.abs(Number(o.amount) - Number(p.amount)) < 0.01
        && Math.abs(time(o.createdAt) - t) <= SAME_RECORD_WINDOW_MS);
      if (twin) {
        usedTwins.add(twin.id);
        idMap.set(p.id, twin.id);
        drop.debtPayments.push(p.id);
        continue;
      }
    }
    keepOrRename(p.id, send.debtPayments);
  }

  return { idMap, drop, send, newProductCodes };
}
