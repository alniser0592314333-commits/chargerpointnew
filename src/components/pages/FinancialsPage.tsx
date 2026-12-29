import React, { useEffect, useState } from 'react';
import { useI18n } from '../../i18n/i18nContext';
import {
  getFinancialsOverviewData,
  searchFinancialCustomers,
  UIFinancialsOverviewData,
  UIFinancialCustomerItem,
  useStoreSubscription,
} from './dayOrdersStore';
import { Search, Users, Banknote, ChevronLeft, ChevronRight } from 'lucide-react';

export interface FinancialsPageProps {
  onNavigate?: (path: string) => void;
}

export const FinancialsPage: React.FC<FinancialsPageProps> = ({ onNavigate }) => {
  const { t, isRTL, formatCurrency } = useI18n();
  const storeVersion = useStoreSubscription(['financialLedger', 'payments', 'paymentAllocations', 'customers', 'orders', 'orderItems']);
  const [data, setData] = useState<UIFinancialsOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<UIFinancialCustomerItem[]>([]);
  const [isSearching, setIsSearching] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    getFinancialsOverviewData()
      .then((result) => { if (active) setData(result); })
      .catch((error) => console.error('Failed to load financial overview:', error))
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [storeVersion]);

  useEffect(() => {
    const query = searchQuery.trim();
    if (!query) { setSearchResults([]); setIsSearching(false); return; }
    let active = true;
    setIsSearching(true);
    const timer = window.setTimeout(() => {
      void searchFinancialCustomers(query)
        .then((result) => { if (active) setSearchResults(result); })
        .catch((error) => { console.error('Financial customer search failed:', error); if (active) setSearchResults([]); })
        .finally(() => { if (active) setIsSearching(false); });
    }, 180);
    return () => { active = false; window.clearTimeout(timer); };
  }, [searchQuery]);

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
        <p className="mt-1 text-xs text-gray-500 dark:text-[#8eb698]">{t('financialsSubtitle')}</p>
        <button type="button" onClick={() => navigateTo('/app/financials/payments')} className="mt-4 inline-flex items-center gap-2 border-b border-emerald-600 pb-2 text-xs font-bold text-emerald-800 hover:text-emerald-600 dark:border-emerald-400 dark:text-emerald-300">
          <Banknote className="h-4 w-4" />
          <span>{isRTL ? 'دفعات الزبائن المعلّقة ومراجعتها' : 'Pending customer payments and review'}</span>
          {isRTL ? <ChevronLeft size={15} /> : <ChevronRight size={15} />}
        </button>
      </header>

      <section aria-labelledby="financial-summary-heading">
        <div className="mb-2 flex items-center justify-between border-b border-gray-200 pb-2 dark:border-[#14423b]">
          <h2 id="financial-summary-heading" className="text-sm font-bold">{t('financialSummaryTitle')}</h2>
          <span className="text-[11px] text-gray-400">{isRTL ? 'ملخص الحسابات' : 'Account overview'}</span>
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

      <section aria-labelledby="financial-customer-search-heading">
        <div className="mb-3 border-b border-gray-200 pb-2 dark:border-[#14423b]">
          <h2 id="financial-customer-search-heading" className="text-sm font-bold">{t('customerBalancesTitle')}</h2>
          <p className="mt-1 text-[11px] text-gray-500 dark:text-[#8eb698]">{isRTL ? 'ابحث عن زبون بالاسم أو رقم الحساب لعرض رصيده.' : 'Search by customer name or account number to view a balance.'}</p>
        </div>
        <div className="relative">
          <Search className={`absolute top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 ${isRTL ? 'right-3' : 'left-3'}`} />
          <input value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder={t('searchFinancialCustomerPlaceholder')} className={`w-full border-b border-gray-300 bg-transparent py-3 text-sm text-gray-900 outline-none placeholder:text-gray-400 focus:border-emerald-600 dark:border-[#28584c] dark:text-[#daf1de] ${isRTL ? 'pr-9 pl-3' : 'pl-9 pr-3'}`} />
        </div>
        {searchQuery.trim() && <div className="mt-2">
          {isSearching ? <p className="py-4 text-center text-xs text-gray-400">{isRTL ? 'جارٍ البحث…' : 'Searching…'}</p>
            : searchResults.length === 0 ? <p className="py-4 text-center text-xs text-gray-500">{t('noCustomersFound')}</p>
            : <div className="divide-y divide-gray-100 dark:divide-[#123d37]">{searchResults.map((customer) => <button key={customer.id} type="button" onClick={() => navigateTo(`/app/financials/customers/${customer.id}`)} className="flex w-full items-center justify-between gap-3 py-3 text-start hover:bg-gray-50 dark:hover:bg-[#0c312b]/50">
              <span className="min-w-0"><span className="block truncate text-xs font-semibold">{customer.name}</span><span className="mt-1 block text-[11px] text-gray-400">{customer.code}</span></span>
              <span className={`shrink-0 font-mono text-xs font-bold ${customer.currentBalanceMinor < 0 ? 'text-rose-600 dark:text-rose-400' : customer.currentBalanceMinor > 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-gray-500'}`}>{customer.currentBalanceMinor > 0 ? '+' : ''}{formatCurrency(customer.currentBalanceMinor)}</span>
            </button>)}</div>}
        </div>}
        <button type="button" onClick={() => navigateTo('/app/financials/customers')} className="mt-4 flex w-full items-center justify-between border-y border-gray-200 py-3 text-start text-xs font-bold text-emerald-800 hover:text-emerald-600 dark:border-[#14423b] dark:text-emerald-300">
          <span className="flex items-center gap-2"><Users size={16} />{t('viewAllFinancialCustomers')}</span>
          {isRTL ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
        </button>
      </section>
    </main>
  );
};
