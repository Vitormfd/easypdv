// Tipos do sistema PDV

export type PaymentMethod = 'dinheiro' | 'pix' | 'cartao_credito' | 'cartao_debito' | 'fiado';
export type ProductUnit = 'un' | 'kg' | 'lt';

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
  createdAt: string;
}

export interface CartItem {
  product: Product;
  quantity: number;
  discount: number; // percentage 0-100
  subtotal: number;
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
