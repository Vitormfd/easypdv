import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import { TrendingUp, TrendingDown, ShoppingCart, Receipt, DollarSign, BookOpen, AlertTriangle, Archive, Package, Users, Percent } from 'lucide-react';
import { getAllSales, getCustomerCredit, getCustomerDebt, getCustomers, getOpenRegisterTotals, getProducts, getReportHelpers } from '@/lib/store';
import { buildSalesReport } from '@/lib/reports';
import { formatCurrency } from '@/lib/format';

const REFRESH_KEYS = new Set([
  'pdv_sales', 'pdv_sale_adjustments', 'pdv_products', 'pdv_customers',
  'pdv_debt_payments', 'pdv_cash_registers', 'pdv_customer_debts',
]);

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Variação em % contra ontem no mesmo horário. */
function Change({ today, yesterday }: { today: number; yesterday: number }) {
  if (yesterday <= 0) {
    return <span className="text-xs text-muted-foreground">{today > 0 ? 'Ontem até agora: sem vendas' : '—'}</span>;
  }
  const pct = ((today - yesterday) / yesterday) * 100;
  const up = pct >= 0;
  const Icon = up ? TrendingUp : TrendingDown;
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${up ? 'text-success' : 'text-destructive'}`}>
      <Icon className="w-3.5 h-3.5" />
      {up ? '+' : ''}{pct.toFixed(0)}% vs ontem até agora
    </span>
  );
}

export default function PainelPage() {
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const onData = (event: Event) => {
      const key = (event as CustomEvent<{ key?: string }>).detail?.key;
      if (key && REFRESH_KEYS.has(key)) setRefresh(r => r + 1);
    };
    window.addEventListener('pdv:data-updated', onData);
    // Atualiza também com o passar do tempo (comparação com ontem "até agora").
    const timer = setInterval(() => setRefresh(r => r + 1), 60_000);
    return () => {
      window.removeEventListener('pdv:data-updated', onData);
      clearInterval(timer);
    };
  }, []);

  const data = useMemo(() => {
    const now = new Date();
    const todayStart = startOfDay(now);
    const yesterdayStart = new Date(todayStart.getTime() - 86400000);
    const yesterdaySameTime = new Date(now.getTime() - 86400000);
    const sales = getAllSales();
    const helpers = getReportHelpers();

    const inRange = (start: Date, end: Date) => sales.filter(s => {
      const d = new Date(s.createdAt);
      return d >= start && d <= end;
    });
    const todaySales = inRange(todayStart, now);
    const today = buildSalesReport(todaySales, helpers);
    const yesterday = buildSalesReport(inRange(yesterdayStart, yesterdaySameTime), helpers);
    const cancelledToday = todaySales.filter(s => s.status === 'cancelled');

    const debtors = getCustomers()
      .map(c => ({ id: c.id, name: c.name, debt: getCustomerDebt(c.id), overdue: getCustomerCredit(c.id).overdueAmount }))
      .filter(c => c.debt > 0.004)
      .sort((a, b) => b.debt - a.debt);

    const products = getProducts().filter(p => p.isActive !== false);
    const negative = products.filter(p => p.stock < 0);
    const low = products
      .filter(p => p.stock >= 0 && p.stock <= p.minStock)
      .sort((a, b) => (a.stock - a.minStock) - (b.stock - b.minStock));

    const firstHour = today.hourly.findIndex(v => v > 0);
    const lastHour = 23 - [...today.hourly].reverse().findIndex(v => v > 0);
    const hours = firstHour === -1
      ? []
      : today.hourly
          .slice(Math.min(firstHour, now.getHours()), Math.max(lastHour, now.getHours()) + 1)
          .map((value, i) => ({ hour: `${Math.min(firstHour, now.getHours()) + i}h`, total: value }));

    return {
      today,
      yesterday,
      cancelledToday,
      debtors,
      totalDebt: debtors.reduce((acc, c) => acc + c.debt, 0),
      negative,
      low,
      register: getOpenRegisterTotals(),
      hours,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh]);

  const { today, yesterday, register } = data;
  const todayLabel = new Date().toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });

  return (
    <div className="space-y-5 animate-fade-in">
      <div>
        <h2 className="text-2xl font-bold">Painel do dia</h2>
        <p className="text-sm text-muted-foreground first-letter:uppercase">{todayLabel}</p>
      </div>

      {/* Principais números */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { label: 'Faturamento', value: formatCurrency(today.revenue), icon: TrendingUp, color: 'text-primary', change: <Change today={today.revenue} yesterday={yesterday.revenue} /> },
          { label: 'Vendas', value: String(today.salesCount), icon: ShoppingCart, color: 'text-accent', change: <Change today={today.salesCount} yesterday={yesterday.salesCount} /> },
          { label: 'Ticket médio', value: formatCurrency(today.averageTicket), icon: Receipt, color: 'text-secondary', change: <Change today={today.averageTicket} yesterday={yesterday.averageTicket} /> },
          { label: 'Lucro bruto', value: formatCurrency(today.grossProfit), icon: Percent, color: 'text-success', change: <span className="text-xs text-muted-foreground">Margem {today.margin.toFixed(1)}%</span> },
        ].map(kpi => (
          <div key={kpi.label} className="card-pdv p-4 space-y-1">
            <div className="flex items-center gap-2">
              <kpi.icon className={`w-4 h-4 ${kpi.color}`} />
              <span className="text-xs text-muted-foreground font-medium uppercase">{kpi.label}</span>
            </div>
            <p className="text-2xl font-extrabold tabular-nums">{kpi.value}</p>
            {kpi.change}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { label: 'Recebido hoje', value: formatCurrency(today.received), hint: `Vendas ${formatCurrency(today.receivedFromSales)} + fiado ${formatCurrency(today.receivedFromDebts)}`, icon: DollarSign },
          { label: 'Vendido no fiado', value: formatCurrency(today.fiadoGiven), hint: 'Hoje', icon: BookOpen },
          { label: 'Fiado a receber', value: formatCurrency(data.totalDebt), hint: data.debtors.some(d => d.overdue > 0)
            ? `Vencido: ${formatCurrency(data.debtors.reduce((acc, d) => acc + d.overdue, 0))} • ${data.debtors.filter(d => d.overdue > 0).length} cliente(s)`
            : `${data.debtors.length} cliente(s) devendo`, icon: Users },
          { label: 'Canceladas hoje', value: String(data.cancelledToday.length), hint: data.cancelledToday.length ? 'Veja os motivos nas vendas do dia' : 'Nenhuma', icon: AlertTriangle },
        ].map(kpi => (
          <div key={kpi.label} className="rounded-xl border border-border bg-card px-4 py-3">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground font-medium uppercase">
              <kpi.icon className="w-3.5 h-3.5" /> {kpi.label}
            </div>
            <p className="text-lg font-bold tabular-nums">{kpi.value}</p>
            <p className="text-[11px] text-muted-foreground">{kpi.hint}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Vendas por hora */}
        <div className="card-pdv p-4 lg:col-span-2">
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3">Vendas por hora</h3>
          {data.hours.length === 0 ? (
            <p className="text-muted-foreground text-sm py-10 text-center">Nenhuma venda hoje ainda</p>
          ) : (
            <div className="h-52">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data.hours}>
                  <XAxis dataKey="hour" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} tickFormatter={v => `R$${v}`} width={60} />
                  <Tooltip formatter={(v: number) => formatCurrency(v)} />
                  <Bar dataKey="total" fill="hsl(142, 50%, 38%)" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Caixa */}
        <div className="card-pdv p-4 space-y-2">
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide flex items-center gap-1.5">
            <Archive className="w-4 h-4" /> Caixa
          </h3>
          {register ? (
            <div className="space-y-1.5 text-sm">
              <p className="text-success font-semibold">
                Aberto desde {new Date(register.register.openedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
              </p>
              <div className="flex justify-between"><span className="text-muted-foreground">Valor inicial</span><span className="tabular-nums">{formatCurrency(register.register.openingAmount)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Dinheiro</span><span className="tabular-nums">{formatCurrency(register.totalDinheiro)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">PIX</span><span className="tabular-nums">{formatCurrency(register.totalPix)}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Cartão</span><span className="tabular-nums">{formatCurrency(register.totalCartao)}</span></div>
              <div className="flex justify-between border-t border-border pt-1.5 font-semibold">
                <span>Esperado na gaveta</span>
                <span className="tabular-nums text-primary">{formatCurrency(register.register.openingAmount + register.totalDinheiro)}</span>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Caixa fechado. <Link to="/" className="text-primary font-medium hover:underline">Abrir caixa</Link></p>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Mais vendidos */}
        <div className="card-pdv p-4">
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3 flex items-center gap-1.5">
            <ShoppingCart className="w-4 h-4" /> Mais vendidos hoje
          </h3>
          {today.products.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma venda hoje ainda</p>
          ) : (
            <ol className="space-y-1.5 text-sm">
              {today.products.slice(0, 5).map((p, i) => (
                <li key={p.productId} className="flex justify-between gap-2">
                  <span className="truncate"><span className="text-muted-foreground mr-1.5">{i + 1}.</span>{p.name}</span>
                  <span className="tabular-nums font-medium whitespace-nowrap">{+p.quantity.toFixed(3)} · {formatCurrency(p.revenue)}</span>
                </li>
              ))}
            </ol>
          )}
        </div>

        {/* Estoque */}
        <div className="card-pdv p-4">
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3 flex items-center gap-1.5">
            <Package className="w-4 h-4" /> Estoque
          </h3>
          {data.negative.length > 0 && (
            <p className="text-sm text-destructive font-medium mb-2">{data.negative.length} produto(s) com estoque negativo</p>
          )}
          {data.low.length === 0 && data.negative.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum produto com estoque baixo</p>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {[...data.negative, ...data.low].slice(0, 6).map(p => (
                <li key={p.id} className="flex justify-between gap-2">
                  <span className="truncate">{p.name}</span>
                  <span className={`tabular-nums font-medium whitespace-nowrap ${p.stock < 0 ? 'text-destructive' : 'text-warning'}`}>
                    {p.stock} / mín. {p.minStock}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {data.low.length + data.negative.length > 6 && (
            <Link to="/reposicao" className="text-xs text-primary font-medium hover:underline mt-2 inline-block">
              Ver todos ({data.low.length + data.negative.length})
            </Link>
          )}
        </div>

        {/* Quem mais deve */}
        <div className="card-pdv p-4">
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide mb-3 flex items-center gap-1.5">
            <BookOpen className="w-4 h-4" /> Maiores dívidas
          </h3>
          {data.debtors.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum cliente devendo</p>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {data.debtors.slice(0, 5).map(c => (
                <li key={c.id} className="flex justify-between gap-2">
                  <Link to={`/extrato?id=${c.id}`} className="truncate hover:underline">{c.name}</Link>
                  <span className="tabular-nums font-medium text-warning whitespace-nowrap">{formatCurrency(c.debt)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
