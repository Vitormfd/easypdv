import type { Promotion, PromotionType } from '@/types/pdv';
import { normalizePromotion } from '@/lib/promotions';

export interface PromotionForm {
  type: '' | PromotionType;
  price: string;
  minQuantity: string;
  buyQuantity: string;
  payQuantity: string;
  startsOn: string;
  endsOn: string;
}

export const emptyPromotionForm: PromotionForm = {
  type: '', price: '', minQuantity: '', buyQuantity: '', payQuantity: '', startsOn: '', endsOn: '',
};

export function promotionToForm(promotion: Promotion | undefined): PromotionForm {
  if (!promotion) return emptyPromotionForm;
  const str = (v: number | undefined) => (v === undefined ? '' : String(v));
  return {
    type: promotion.type,
    price: str(promotion.price),
    minQuantity: str(promotion.minQuantity),
    buyQuantity: str(promotion.buyQuantity),
    payQuantity: str(promotion.payQuantity),
    startsOn: promotion.startsOn ?? '',
    endsOn: promotion.endsOn ?? '',
  };
}

const parse = (v: string) => {
  const n = parseFloat(v.replace(',', '.'));
  return Number.isFinite(n) ? n : undefined;
};

/** Promoção do formulário (undefined = sem promoção). */
export function formToPromotion(form: PromotionForm): Promotion | undefined {
  if (!form.type) return undefined;
  return normalizePromotion({
    type: form.type,
    price: parse(form.price),
    minQuantity: parse(form.minQuantity),
    buyQuantity: parse(form.buyQuantity),
    payQuantity: parse(form.payQuantity),
    startsOn: form.startsOn || undefined,
    endsOn: form.endsOn || undefined,
  });
}
