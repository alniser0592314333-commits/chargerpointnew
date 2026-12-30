import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, ReceiptText, Search, X } from 'lucide-react';
import { useI18n } from '../../i18n/i18nContext';
import { FinancialLedgerEntity, PaymentAllocationEntity, PaymentEntity, CustomerEntity } from '../../domain/models';
import { localDb } from '../../infrastructure/localDb/localDb';
import { ensureStoreHydrated, getCustomerFinancialHistory, UICustomerFinancialItem, useStoreSubscription } from './dayOrdersStore';

interface PaymentHistoryRow extends PaymentEntity {
  customerName: string;
  allocations: PaymentAllocationEntity[];
  isBonus?: boolean;
  preBalanceMinor?: number;
  postBalanceMinor?: number;
}

const paymentMethodLabel = (method: string, isAr: boolean): string => {
  const key = String(method || '').trim().toUpperCase();
  const labels: Record<string, [string, string]> = {
    CASH: ['نقدي', 'Cash'],
    JAWAL_PAY: ['جوال باي', 'Jawwal Pay'],
    JAWALPAY: ['جوال باي', 'Jawwal Pay'],
    ALPAL_PAY: ['بال باي', 'Al Pal Pay'],
    ALPALPAY: ['بال باي', 'Al Pal Pay'],
    BANK_TRANSFER: ['حوالة بنكية', 'Bank transfer'],
    TRANSFER: ['حوالة', 'Transfer'],
    GIFT: ['هدية', 'Gift'],
    GIFT_PAYMENT: ['هدية', 'Gift'],
    BONUS: ['هدية', 'Gift'],
  };
  return labels[key]?.[isAr ? 0 : 1] || method || (isAr ? 'غير محدد' : 'Unspecified');
};

export const FinancialPaymentHistoryPage: React.FC<{ onBack?: () => void }> = ({ onBack }) => {
  const { locale, formatCurrency, formatDateTime } = useI18n();
  const isAr = locale === 'ar';
  const storeVersion = useStoreSubscription(['payments', 'customers', 'paymentAllocations', 'financialLedger']);
  const [rows, setRows] = useState<PaymentHistoryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void (async () => {
      await ensureStoreHydrated();
      const [payments, customers, allocations, ledger] = await Promise.all([
        localDb.list<PaymentEntity>('payments'),
        localDb.list<CustomerEntity>('customers'),
        localDb.list<PaymentAllocationEntity>('paymentAllocations'),
        localDb.list<FinancialLedgerEntity>('financialLedger'),
      ]);
      // Use the canonical customer ledger projection for historical balances.
      // It includes accepted ledger rows and pending local-first ledger overlays.
      const customerIds = Array.from(new Set([
        ...payments.map((payment) => payment.customerId),
        ...ledger.filter((event) => event.eventType === 'BONUS').map((event) => event.customerId),
      ]));
      const histories = await Promise.all(customerIds.map(async (customerId) => ({
        customerId,
        history: await getCustomerFinancialHistory(customerId, isAr ? 'ar' : 'en'),
      })));
      const historyByCustomer = new Map<string, UICustomerFinancialItem[]>(
        histories.map(({ customerId, history }) => [customerId, history])
      );
      if (!active) return;
      const customerNames = new Map(customers.map((customer) => [customer.id, customer.name]));
      const allocationsByPayment = new Map<string, PaymentAllocationEntity[]>();
      for (const allocation of allocations) {
        const list = allocationsByPayment.get(allocation.paymentId) || [];
        list.push(allocation);
        allocationsByPayment.set(allocation.paymentId, list);
      }
      const paymentRows: PaymentHistoryRow[] = payments.map((payment) => ({
        ...payment,
        customerName: customerNames.get(payment.customerId) || (isAr ? 'زبون غير معروف' : 'Unknown customer'),
        allocations: allocationsByPayment.get(payment.id) || [],
        ...(() => {
          const ledgerEvent = (historyByCustomer.get(payment.customerId) || []).find((event) =>
            (event.referenceId === payment.id || event.id === payment.id) &&
            ['PAYMENT', 'CREDIT_ADJUSTMENT'].includes(event.eventType)
          );
          return ledgerEvent ? {
            preBalanceMinor: ledgerEvent.preBalanceMinor,
            postBalanceMinor: ledgerEvent.postBalanceMinor,
          } : {};
        })(),
      }));
      // BONUS is a customer reward ledger event, not a PaymentEntity. Include it
      // in this unified history without changing or reclassifying the financial ledger.
      const bonusRows: PaymentHistoryRow[] = ledger
        .filter((event) => event.eventType === 'BONUS')
        .map((event) => ({
          id: event.id,
          customerId: event.customerId,
          amountMinor: event.amountMinor,
          paymentMethod: 'BONUS',
          reference: String(event.metadata?.note ?? event.metadata?.description ?? ''),
          actorAdminId: event.actorAdminId || '',
          commandId: event.referenceId || event.id,
          createdAt: event.createdAt,
          customerName: customerNames.get(event.customerId) || (isAr ? 'زبون غير معروف' : 'Unknown customer'),
          allocations: [],
          isBonus: true,
          ...(() => {
            const ledgerEvent = (historyByCustomer.get(event.customerId) || []).find((entry) =>
              entry.id === event.id && entry.eventType === 'BONUS'
            );
            return ledgerEvent ? {
              preBalanceMinor: ledgerEvent.preBalanceMinor,
              postBalanceMinor: ledgerEvent.postBalanceMinor,
            } : {};
          })(),
        }));
      const result = [...paymentRows, ...bonusRows].sort((a, b) => {
        const timeDifference = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        return timeDifference || a.id.localeCompare(b.id);
      });
      setRows(result);
    })().catch((loadError) => {
      console.error('Failed to load complete payment history:', loadError);
      if (active) setError(isAr ? 'تعذّر تحميل سجل الدفعات. حاول تحديث الصفحة.' : 'Could not load payment history. Try refreshing the page.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [storeVersion, isAr]);

  const normalizeSearch = (value: string): string => value
    .toLocaleLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim();

  const filteredRows = useMemo(() => {
    const query = normalizeSearch(searchQuery);
    if (!query) return rows;
    return rows.filter((payment) => normalizeSearch(payment.customerName).includes(query));
  }, [rows, searchQuery]);

  const totalMinor = useMemo(() => filteredRows.reduce((sum, payment) => sum + Number(payment.amountMinor || 0), 0), [filteredRows]);

  const displayDate = (value: string): string => {
    if (!value) return isAr ? 'غير متوفر' : 'Not available';
    const timestamp = new Date(value).getTime();
    return Number.isFinite(timestamp) ? formatDateTime(value) : value;
  };

  return (
    <main className="mx-auto max-w-3xl space-y-5 px-4 pb-24 pt-2 text-gray-900 dark:text-[#daf1de] sm:px-6">
      <header className="flex items-center gap-3 border-b border-gray-200 pb-4 dark:border-[#14423b]">
        {onBack && <button type="button" onClick={onBack} aria-label={isAr ? 'العودة إلى المالية' : 'Back to finances'} className="rounded-full p-2 text-gray-500 hover:bg-gray-100 dark:hover:bg-[#0c312b]"><span aria-hidden="true">{isAr ? '→' : '←'}</span></button>}
        <div className="min-w-0">
          <h1 className="text-xl font-bold tracking-tight">{isAr ? 'سجل الدفعات' : 'Payment history'}</h1>
          <p className="mt-1 text-xs text-gray-500 dark:text-[#8eb698]">{isAr ? 'جميع الدفعات المسجلة، مرتبة من الأقدم إلى الأحدث' : 'All recorded payments, from oldest to newest'}</p>
        </div>
      </header>

      <div className="relative">
        <label htmlFor="payment-history-customer-search" className="sr-only">{isAr ? 'ابحث باسم العميل' : 'Search by customer name'}</label>
        <Search size={18} aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-gray-400 dark:text-[#789b87]" />
        <input
          id="payment-history-customer-search"
          type="search"
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder={isAr ? 'ابحث عن اسم العميل...' : 'Search customer name...'}
          autoComplete="off"
          className="w-full rounded-xl border border-gray-200 bg-gray-50/80 py-3 ps-10 pe-10 text-sm text-gray-800 outline-none transition placeholder:text-gray-400 focus:border-emerald-500 focus:bg-white focus:ring-2 focus:ring-emerald-500/10 dark:border-[#1c5145] dark:bg-[#0b2b26] dark:text-[#daf1de] dark:placeholder:text-[#789b87] dark:focus:bg-[#0d332c]"
        />
        {searchQuery && (
          <button type="button" onClick={() => setSearchQuery('')} aria-label={isAr ? 'مسح البحث' : 'Clear search'} className="absolute end-2 top-1/2 -translate-y-1/2 rounded-full p-2 text-gray-400 hover:bg-gray-200/70 dark:hover:bg-[#17453b]">
            <X size={15} />
          </button>
        )}
      </div>

      <section className="flex items-center justify-between gap-3 border-b border-gray-200 pb-3 dark:border-[#14423b]" aria-live="polite">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <ReceiptText size={17} className="text-emerald-700 dark:text-emerald-300" />
          <span>{isAr ? 'إجمالي المبالغ المعروضة' : 'Total displayed amounts'}</span>
          <span className="text-xs font-normal text-gray-500">({filteredRows.length})</span>
        </div>
        <span className="font-mono text-sm font-bold tabular-nums text-emerald-700 dark:text-emerald-300">{formatCurrency(totalMinor)}</span>
      </section>

      {loading ? (
        <div className="space-y-4 py-3" aria-label={isAr ? 'جارٍ التحميل' : 'Loading'}>
          {[1, 2, 3, 4, 5].map((item) => <div key={item} className="h-12 animate-pulse rounded bg-gray-100 dark:bg-[#0c312b]" />)}
        </div>
      ) : error ? (
        <p role="alert" className="py-8 text-center text-xs text-rose-600 dark:text-rose-400">{error}</p>
      ) : filteredRows.length === 0 ? (
        <p className="py-10 text-center text-xs text-gray-500 dark:text-[#8eb698]">{searchQuery.trim() ? (isAr ? 'ما لقينا أي عمليات مسجلة لهذا العميل.' : 'No transactions found for this customer.') : (isAr ? 'لا توجد دفعات مسجلة حتى الآن.' : 'No recorded payments yet.')}</p>
      ) : (
        <div className="divide-y divide-gray-100 dark:divide-[#123d37]">
          {filteredRows.map((payment) => {
            const expanded = expandedId === payment.id;
            const allocatedMinor = payment.allocations.reduce((sum, allocation) => sum + Number(allocation.allocatedAmountMinor || 0), 0);
            return (
              <article key={payment.id} className="min-w-0">
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={`payment-details-${payment.id}`}
                  onClick={() => setExpandedId(expanded ? null : payment.id)}
                  className="flex w-full items-center justify-between gap-3 py-3 text-start transition-colors hover:bg-gray-50 dark:hover:bg-[#0c312b]/40"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold">{payment.customerName}</span>
                    <span className="mt-1 block text-[11px] text-gray-500 dark:text-[#8eb698]">{payment.isBonus ? (isAr ? 'مكافأة / بونص' : 'Bonus reward') : paymentMethodLabel(payment.paymentMethod, isAr)} · {displayDate(payment.createdAt)}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-sm font-bold tabular-nums">{formatCurrency(payment.amountMinor)}</span>
                    {expanded ? <ChevronUp size={17} className="text-gray-400" /> : <ChevronDown size={17} className="text-gray-400" />}
                  </span>
                </button>
                {expanded && (
                  <div id={`payment-details-${payment.id}`} className="mb-3 space-y-2 border-s-2 border-emerald-600/50 py-2 ps-3 text-xs dark:border-emerald-400/40">
                    <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'المبلغ' : 'Amount'}</span><strong className="font-mono tabular-nums">{formatCurrency(payment.amountMinor)}</strong></div>
                    <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'نوع العملية' : 'Transaction type'}</span><strong>{payment.isBonus ? (isAr ? 'مكافأة / بونص' : 'Bonus reward') : paymentMethodLabel(payment.paymentMethod, isAr)}</strong></div>
                    <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'تاريخ ووقت التسجيل' : 'Recorded at'}</span><strong className="text-end">{displayDate(payment.createdAt)}</strong></div>
                    <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? (payment.isBonus ? 'الرصيد قبل البونص' : 'الرصيد قبل الدفعة') : (payment.isBonus ? 'Balance before bonus' : 'Balance before payment')}</span><strong className="font-mono tabular-nums">{payment.preBalanceMinor === undefined ? (isAr ? 'غير متاح' : 'Unavailable') : formatCurrency(payment.preBalanceMinor)}</strong></div>
                    <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? (payment.isBonus ? 'الرصيد بعد البونص' : 'الرصيد بعد الدفعة') : (payment.isBonus ? 'Balance after bonus' : 'Balance after payment')}</span><strong className="font-mono tabular-nums">{payment.postBalanceMinor === undefined ? (isAr ? 'غير متاح' : 'Unavailable') : formatCurrency(payment.postBalanceMinor)}</strong></div>
                    {payment.reference && <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'الملاحظات / المرجع' : 'Notes / reference'}</span><strong className="max-w-[65%] whitespace-pre-wrap break-words text-end">{payment.reference}</strong></div>}
                    <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'عدد التخصيصات' : 'Allocations'}</span><strong>{payment.allocations.length}</strong></div>
                    {payment.allocations.length > 0 && <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'المبلغ الموزع على الطلبات' : 'Amount allocated to orders'}</span><strong className="font-mono tabular-nums">{formatCurrency(allocatedMinor)}</strong></div>}
                    <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'رقم العملية' : 'Payment ID'}</span><span className="max-w-[65%] break-all text-end font-mono text-[10px]">{payment.id}</span></div>
                    {payment.actorAdminId && <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'معرّف المسؤول المسجّل' : 'Recorded by (admin ID)'}</span><span className="max-w-[65%] break-all text-end font-mono text-[10px]">{payment.actorAdminId}</span></div>}
                    {payment.commandId && <div className="flex justify-between gap-3"><span className="text-gray-500 dark:text-[#8eb698]">{isAr ? 'معرّف أمر التسجيل' : 'Command ID'}</span><span className="max-w-[65%] break-all text-end font-mono text-[10px]">{payment.commandId}</span></div>}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </main>
  );
};
