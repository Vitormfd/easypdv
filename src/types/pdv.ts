// Tipos do sistema PDV

export type PaymentMethod = 'dinheiro' | 'pix' | 'cartao_credito' | 'cartao_debito' | 'fiado';
export type ProductUnit = 'un' | 'kg' | 'lt';

export type PromotionType = 'price' | 'wholesale' | 'buy_pay';

/**
 * Promoção do produto (uma por produto):
 * - price: preço promocional (`price`) no período.
 * - wholesale: a partir de `minQuantity` unidades, cada uma sai por `price`.
 * - buy_pay: leve `buyQuantity`, pague `payQuantity`.
 * Sem datas, vale sem prazo. Datas no formato AAAA-MM-DD, inclusive.
 */
export interface Promotion {
  type: PromotionType;
  price?: number;
  minQuantity?: number;
  buyQuantity?: number;
  payQuantity?: number;
  startsOn?: string;
  endsOn?: string;
}

export interface Product {
  id: string;
  code: string;
  barcode?: string;
  name: string;
  price: number;
  cost: number;
  stock: number;
  unit: ProductUnit;
  minStock: number;
  isActive?: boolean;
  status?: 'active' | 'inactive';
  expiryDate?: string;
  promotion?: Promotion;
  createdAt: string;
}

export interface CartItem {
  product: Product;
  quantity: number;
  discount: number; // percentage 0-100
  subtotal: number;
  /** Desconto da promoção, em R$ (antes do desconto manual). */
  promoDiscount?: number;
  promoLabel?: string;
}

export interface PaymentEntry {
  method: PaymentMethod;
  amount: number;
}

export interface SaleItem {
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  /** Valor do item já com o desconto do item. */
  subtotal: number;
  /** Desconto do item em % (0 a 100). */
  discount?: number;
  /** Custo unitário do produto no momento da venda (para o lucro não mudar quando o custo muda). */
  unitCost?: number;
  /** Desconto da promoção, em R$. subtotal = (quantidade × preço - promoDiscount) × (1 - discount%). */
  promoDiscount?: number;
  /** Nome da promoção aplicada (ex.: "Leve 3 pague 2"). */
  promoLabel?: string;
}

export interface Sale {
  id: string;
  items: SaleItem[];
  total: number;
  /** Soma dos itens (já com desconto de item), antes do desconto e do acréscimo da venda. */
  subtotal?: number;
  /** Desconto na venda inteira, em R$. total = subtotal - discountAmount + surchargeAmount. */
  discountAmount?: number;
  /** Acréscimo na venda (taxa de entrega, juros do cartão), em R$. */
  surchargeAmount?: number;
  payments: PaymentEntry[];
  /** @deprecated use payments array */
  paymentMethod: PaymentMethod;
  customerId?: string;
  customerName?: string;
  fiadoAmount?: number;
  isDebtPayment?: boolean;
  createdAt: string;
  /** Vendas não são mais apagadas: cancelar marca a venda e guarda o motivo. */
  status?: SaleStatus;
  cancelledAt?: string;
  cancelReason?: string;
}

export type SaleStatus = 'completed' | 'cancelled';

export type CustomerStatus = 'active' | 'blocked';

export interface Customer {
  id: string;
  name: string;
  phone: string;
  address?: string;
  cpf?: string;
  notes?: string;
  creditLimit?: number;
  monthlyLimit?: number;
  /** Dia de vencimento do crediário (1 a 28). Sem valor, usa o padrão da loja. */
  dueDay?: number;
  status: CustomerStatus;
  createdAt: string;
}

export interface DebtPayment {
  id: string;
  customerId: string;
  amount: number;
  paymentMethod?: PaymentMethod;
  createdAt: string;
  /** Venda espelho criada junto com o recebimento. */
  saleId?: string;
  cancelledAt?: string;
}

export interface StockEntry {
  id: string;
  productId: string;
  quantity: number;
  createdAt: string;
}

/** Origem de uma movimentação de estoque. */
export type StockMovementOrigin =
  | 'inicial'
  | 'entrada'
  | 'saida'
  | 'inventario'
  | 'venda'
  | 'cancelamento'
  | 'edicao_venda';

export interface StockMovement {
  id: string;
  productId: string;
  /** 'delta' soma a quantidade ao estoque; 'set' (inventário) define o estoque. */
  mode: 'delta' | 'set';
  quantity: number;
  origin: StockMovementOrigin;
  reason?: string;
  createdAt: string;
  /** Saldo depois da movimentação (vem do servidor). */
  balanceAfter?: number;
  saleId?: string;
}

export interface SaleAdjustment {
  id: string;
  saleId: string;
  items: SaleItem[];
  previousTotal: number;
  newTotal: number;
  difference: number;
  payments: PaymentEntry[];
  reason: string;
  createdAt: string;
}

export interface CashRegister {
  id: string;
  openedAt: string;
  closedAt?: string;
  openingAmount: number;
  closingAmount?: number;
  expectedAmount?: number;
  difference?: number;
  totalSales: number;
  totalDinheiro: number;
  totalPix: number;
  totalCartao: number;
  totalFiado: number;
  salesCount: number;
  status: 'open' | 'closed';
}
