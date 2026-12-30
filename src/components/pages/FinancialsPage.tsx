import React, { useEffect, useState } from 'react';
import { useI18n } from '../../i18n/i18nContext';
import {
  getFinancialsOverviewData,
  UIFinancialsOverviewData,
  useStoreSubscription,
} from './dayOrdersStore';
import { Users, Banknote, ReceiptText, ChevronLeft, ChevronRight } from 'lucide-react';

export interface FinancialsPageProps {
  onNavigate?: (path: string) => void;
}

export const FinancialsPage: React.FC<FinancialsPageProps> = ({ onNavigate }) => {
  const { t, isRTL, formatCurrency } = useI18n();
  const storeVersion = useStoreSubscription(['financialLedger', 'payments', 'paymentAllocations', 'customers', 'orders', 'orderItems']);
  const [data, setData] = useState<UIFinancialsOverviewData | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    getFinancialsOverviewData()
      .then((result) => { if (active) setData(result); })
      .catch((error) => console.error('Failed to load financial overview:', error))
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [storeVersion]);

  const navigateTo = (path: string) => onNavigate?.(path);
  const rows = data ? [
    { label: t('totalOrders'), value: String(data.totalOrdersCount), kind: 'count' as const },
    { label: t('totalOrderValue'), value: formatCurrency(data.totalOrdersValueMinor), kind: 'normal' as const },
    { label: t('totalCollected'), value: formatCurrency(data.totalCollectedMinor), kind: 'positive' as const },
    { label: t('totalCustomerDebt'), value: formatCurrency(data.totalDebtMinor), kind: 'negative' as const },
    { label: isRTL ? 'أرصدة العملاء الدائنة' : 'Customer credit balances', value: formatCurrency(data.totalCreditMinor), kind: 'positive' as const },
  ] : [];

  return (
    <main className="mx-auto max-w-3xl space-y-7 px-4 pb-24 pt-2 text-gray-900 dark:text-[#daf1de] sm:px-6">
      <header className="border-b border-gray-200 pb-4 dark:border-[#14423b]">
        <h1 className="text-xl font-bold tracking-tight">{t('navFinancials')}</h1>
      </header>

      <section aria-labelledby="financial-summary-heading">
        <div className="mb-2 flex items-center justify-between border-b border-gray-200 pb-2 dark:border-[#14423b]">
          <h2 id="financial-summary-heading" className="text-sm font-bold">{t('financialSummaryTitle')}</h2>
        </div>
        {loading ? <div className="space-y-4 py-3">{[1,2,3,4,5].map((item) => <div key={item} className="h-5 animate-pulse rounded bg-gray-100 dark:bg-[#0c312b]" />)}</div>
          : !data ? <p className="py-6 text-center text-xs text-rose-600">{t('errorOccurred')}</p>
          : <dl className="divide-y divide-gray-100 dark:divide-[#123d37]">
            {rows.map((row) => <div key={row.label} className="flex items-center justify-between gap-4 py-3">
              <dt className="text-xs text-gray-600 dark:text-[#b1d4bf]">{row.label}</dt>
              <dd className={`shrink-0 font-mono text-sm font-bold tabular-nums ${row.kind === 'negative' ? 'text-rose-600 dark:text-rose-400' : row.kind === 'positive' ? 'text-emerald-700 dark:text-emerald-300' : 'text-gray-900 dark:text-[#daf1de]'}`}>{row.value}</dd>
            </div>)}
          </dl>}
      </section>

      <section aria-label={isRTL ? 'روابط الإدارة المالية' : 'Financial management'} className="divide-y divide-gray-200 border-y border-gray-200 dark:divide-[#14423b] dark:border-[#14423b]">
        <button type="button" onClick={() => navigateTo('/app/financials/customers')} className="flex w-full items-center justify-between gap-3 py-4 text-start text-sm font-semibold text-gray-800 transition-colors hover:text-emerald-700 dark:text-[#daf1de] dark:hover:text-emerald-300">
          <span className="flex items-center gap-2"><Users size={16} />{t('viewAllFinancialCustomers')}</span>
          {isRTL ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
        </button>
        <button type="button" onClick={() => navigateTo('/app/financials/payments')} className="flex w-full items-center justify-between gap-3 py-4 text-start text-sm font-semibold text-gray-700 transition-colors hover:text-emerald-700 dark:text-[#c1d5c8] dark:hover:text-emerald-300">
          <span className="flex items-center gap-2"><Banknote className="h-4 w-4" />{isRTL ? 'دفعات الزبائن المعلّقة ومراجعتها' : 'Pending customer payments and review'}</span>
          {isRTL ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
        </button>
        <button type="button" onClick={() => navigateTo('/app/financials/history')} className="flex w-full items-center justify-between gap-3 py-4 text-start text-sm font-semibold text-gray-700 transition-colors hover:text-emerald-700 dark:text-[#c1d5c8] dark:hover:text-emerald-300">
          <span className="flex items-center gap-2"><ReceiptText className="h-4 w-4" />{isRTL ? 'سجل الدفعات' : 'Payment history'}</span>
          {isRTL ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
        </button>
      </section>
    </main>
  );
};
