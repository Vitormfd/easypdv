// src/lib/promotions.ts
/**
 * Promoções por produto: preço promocional no período, preço de atacado por
 * quantidade e "leve X pague Y".
 *
 * O preço do item continua sendo o preço normal do produto; a promoção entra
 * como `promoDiscount` (em R$), para o cupom e os relatórios mostrarem quanto
 * a loja deixou de cobrar. O desconto manual do operador (em %) vem depois e
 * é o único que conta para o limite de desconto do caixa.
 */
import type { Product, Promotion, PromotionType, ProductUnit } from '@/types/pdv';

const round2 = (value: number) => Math.round(value * 100) / 100;
const pad = (n: number) => String(n).padStart(2, '0');

export const PROMOTION_TYPE_LABELS: Record<PromotionType, string> = {
  price: 'Preço promocional',
  wholesale: 'Atacado por quantidade',
  buy_pay: 'Leve X pague Y',
};

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** A promoção vale nesta data? (datas inclusivas; sem data = sem limite) */
export function isPromotionActive(promotion: Promotion | undefined, date: Date = new Date()): promotion is Promotion {
  if (!promotion) return false;
  const today = dayKey(date);
  if (promotion.startsOn && today < promotion.startsOn) return false;
  if (promotion.endsOn && today > promotion.endsOn) return false;
  return true;
}

/** A promoção ainda vai começar? */
export function isPromotionScheduled(promotion: Promotion | undefined, date: Date = new Date()): boolean {
  return !!promotion?.startsOn && dayKey(date) < promotion.startsOn;
}

/** A promoção já terminou? */
export function isPromotionExpired(promotion: Promotion | undefined, date: Date = new Date()): boolean {
  return !!promotion?.endsOn && dayKey(date) > promotion.endsOn;
}

const fmt = (value: number) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Texto curto da promoção, para o PDV, o cupom e a lista de produtos. */
export function describePromotion(promotion: Promotion, unit: ProductUnit = 'un'): string {
  switch (promotion.type) {
    case 'price':
      return `Promoção ${fmt(promotion.price ?? 0)}${unit === 'kg' ? '/kg' : ''}`;
    case 'wholesale':
      return `A partir de ${promotion.minQuantity} ${unit}: ${fmt(promotion.price ?? 0)} cada`;
    case 'buy_pay':
      return `Leve ${promotion.buyQuantity} pague ${promotion.payQuantity}`;
  }
}

/** Período da promoção em texto ("até 07/12", "de 01/12 a 07/12", "sem prazo"). */
export function describePromotionPeriod(promotion: Promotion): string {
  const br = (key: string) => key.split('-').reverse().join('/');
  if (promotion.startsOn && promotion.endsOn) return `de ${br(promotion.startsOn)} a ${br(promotion.endsOn)}`;
  if (promotion.endsOn) return `até ${br(promotion.endsOn)}`;
  if (promotion.startsOn) return `a partir de ${br(promotion.startsOn)}`;
  return 'sem prazo';
}

/** Desconto da promoção (R$) para `quantity` unidades ao preço normal `price`. */
export function promotionDiscount(promotion: Promotion, price: number, quantity: number): number {
  if (!(quantity > 0) || !(price > 0)) return 0;
  switch (promotion.type) {
    case 'price': {
      const promoPrice = promotion.price ?? price;
      return promoPrice < price ? round2(quantity * (price - promoPrice)) : 0;
    }
    case 'wholesale': {
      const min = promotion.minQuantity ?? 0;
      const promoPrice = promotion.price ?? price;
      return min > 0 && quantity >= min - 1e-9 && promoPrice < price ? round2(quantity * (price - promoPrice)) : 0;
    }
    case 'buy_pay': {
      const buy = Math.floor(promotion.buyQuantity ?? 0);
      const pay = Math.floor(promotion.payQuantity ?? 0);
      if (buy < 2 || pay < 1 || pay >= buy) return 0;
      const groups = Math.floor(quantity / buy + 1e-9);
      return round2(groups * (buy - pay) * price);
    }
  }
}

export interface LinePricing {
  subtotal: number;
  promoDiscount: number;
  promoLabel?: string;
}

/**
 * Valor de uma linha do carrinho: quantidade × preço, menos a promoção ativa,
 * menos o desconto manual (%).
 */
export function priceLine(
  product: Pick<Product, 'price' | 'unit' | 'promotion'>,
  quantity: number,
  manualDiscountPercent = 0,
  date: Date = new Date(),
): LinePricing {
  const gross = quantity * product.price;
  const promotion = isPromotionActive(product.promotion, date) ? product.promotion : undefined;
  const promo = promotion ? Math.min(gross, promotionDiscount(promotion, product.price, quantity)) : 0;
  const subtotal = round2((gross - promo) * (1 - (manualDiscountPercent || 0) / 100));
  return {
    subtotal: Math.max(0, subtotal),
    promoDiscount: round2(promo),
    ...(promo > 0 && promotion ? { promoLabel: describePromotion(promotion, product.unit) } : {}),
  };
}

/** Mensagem do primeiro problema da promoção, ou null se estiver certa. */
export function validatePromotion(promotion: Promotion, regularPrice: number, unit: ProductUnit = 'un'): string | null {
  if (promotion.startsOn && promotion.endsOn && promotion.startsOn > promotion.endsOn) {
    return 'A data de início da promoção é depois da data de fim';
  }
  switch (promotion.type) {
    case 'price':
      if (!(promotion.price! > 0)) return 'Informe o preço promocional';
      if (promotion.price! >= regularPrice) return 'O preço promocional precisa ser menor que o preço normal';
      return null;
    case 'wholesale':
      if (!(promotion.minQuantity! > 0)) return 'Informe a quantidade mínima do atacado';
      if (unit === 'un' && promotion.minQuantity! < 2) return 'O atacado precisa começar em 2 unidades ou mais';
      if (!(promotion.price! > 0)) return 'Informe o preço de atacado';
      if (promotion.price! >= regularPrice) return 'O preço de atacado precisa ser menor que o preço normal';
      return null;
    case 'buy_pay':
      if (unit !== 'un') return '"Leve X pague Y" só vale para produtos vendidos por unidade';
      if (!Number.isInteger(promotion.buyQuantity) || promotion.buyQuantity! < 2) return 'Em "leve", use um número inteiro a partir de 2';
      if (!Number.isInteger(promotion.payQuantity) || promotion.payQuantity! < 1) return 'Em "pague", use um número inteiro a partir de 1';
      if (promotion.payQuantity! >= promotion.buyQuantity!) return 'Em "leve X pague Y", o "pague" precisa ser menor que o "leve"';
      return null;
  }
}

/** Preço efetivo por unidade quando a promoção está no melhor caso (para aviso de venda abaixo do custo). */
export function lowestUnitPrice(promotion: Promotion, regularPrice: number): number {
  switch (promotion.type) {
    case 'price':
    case 'wholesale':
      return promotion.price ?? regularPrice;
    case 'buy_pay':
      return promotion.buyQuantity ? (regularPrice * (promotion.payQuantity ?? 0)) / promotion.buyQuantity : regularPrice;
  }
}

/** Deixa só os campos que importam para o tipo (o que vai para o servidor). */
export function normalizePromotion(promotion: Promotion): Promotion {
  const base = {
    type: promotion.type,
    ...(promotion.startsOn ? { startsOn: promotion.startsOn } : {}),
    ...(promotion.endsOn ? { endsOn: promotion.endsOn } : {}),
  };
  switch (promotion.type) {
    case 'price':
      return { ...base, price: round2(promotion.price ?? 0) };
    case 'wholesale':
      return { ...base, price: round2(promotion.price ?? 0), minQuantity: promotion.minQuantity };
    case 'buy_pay':
      return { ...base, buyQuantity: promotion.buyQuantity, payQuantity: promotion.payQuantity };
  }
}

/** Lê a promoção vinda do servidor (JSON livre), descartando o que for inválido. */
export function parsePromotion(value: unknown): Promotion | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.type !== 'price' && raw.type !== 'wholesale' && raw.type !== 'buy_pay') return undefined;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const date = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
  return normalizePromotion({
    type: raw.type,
    price: num(raw.price),
    minQuantity: num(raw.minQuantity),
    buyQuantity: num(raw.buyQuantity),
    payQuantity: num(raw.payQuantity),
    startsOn: date(raw.startsOn),
    endsOn: date(raw.endsOn),
  });
}
