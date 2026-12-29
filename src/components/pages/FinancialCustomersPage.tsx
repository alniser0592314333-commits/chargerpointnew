import React, { useEffect, useState } from 'react';
import { useI18n } from '../../i18n/i18nContext';
import { getFinancialCustomersByFilter, searchFinancialCustomers, UIFinancialCustomerItem } from './dayOrdersStore';
import { Search, ChevronLeft, ChevronRight, Users, TrendingUp, TrendingDown, Filter } from 'lucide-react';

export interface FinancialCustomersPageProps {
  onSelectCustomer: (customerId: string) => void;
}

type BalanceFilter = 'all' | 'credit' | 'debt';

export const FinancialCustomersPage: React.FC<FinancialCustomersPageProps> = ({ onSelectCustomer }) => {
  const { t, isRTL, formatCurrency } = useI18n();
  const [activeFilter, setActiveFilter] = useState<BalanceFilter | null>(null);
  const [customers, setCustomers] = useState<UIFinancialCustomerItem[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    const query = searchQuery.trim();
    if (!query && !activeFilter) {
      setCustomers([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      const request = query
        ? searchFinancialCustomers(query)
        : getFinancialCustomersByFilter(activeFilter as BalanceFilter, 100);
      void request.then((result) => {
        if (active) setCustomers(result);
      }).catch((error) => {
        console.error('Failed to load financial customer list:', error);
        if (active) setCustomers([]);
      }).finally(() => {
        if (active) setLoading(false);
      });
    }, query ? 180 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [activeFilter, searchQuery]);

  const filters: Array<{ id: BalanceFilter; label: string; icon: React.ReactNode; activeClass: string }> = [
    { id: 'debt', label: t('financialsFilterDebt'), icon: <TrendingDown size={15} />, activeClass: 'border-rose-600 text-rose-700 dark:border-rose-400 dark:text-rose-300' },
    { id: 'credit', label: t('financialsFilterCredit'), icon: <TrendingUp size={15} />, activeClass: 'border-emerald-600 text-emerald-700 dark:border-emerald-400 dark:text-emerald-300' },
    { id: 'all', label: t('financialsFilterAll'), icon: <Users size={15} />, activeClass: 'border-emerald-600 text-emerald-700 dark:border-emerald-400 dark:text-emerald-300' },
  ];

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 pb-24 pt-2 text-gray-900 dark:text-[#daf1de] sm:px-6">
      <header className="border-b border-gray-200 pb-4 dark:border-[#14423b]">
        <h1 className="text-xl font-bold tracking-tight">{t('customerBalancesTitle')}</h1>
        <p className="mt-1 text-xs text-gray-500 dark:text-[#8eb698]">{t('customerBalancesSubtitle')}</p>
      </header>

      <section>
        <h2 className="mb-2 text-xs font-bold text-gray-600 dark:text-[#b1d4bf]">{isRTL ? 'تصفية الأرصدة' : 'Filter balances'}</h2>
        <div className="grid grid-cols-3 border-y border-gray-200 dark:border-[#14423b]">
          {filters.map((filter) => <button key={filter.id} type="button" onClick={() => setActiveFilter(filter.id)} aria-pressed={activeFilter === filter.id} className={`flex min-h-12 items-center justify-center gap-2 border-b-2 px-2 py-3 text-xs font-semibold transition-colors ${activeFilter === filter.id ? filter.activeClass : 'border-transparent text-gray-500 hover:text-gray-900 dark:text-[#8eb698] dark:hover:text-[#daf1de]'}`}>
            {filter.icon}<span>{filter.label}</span>
          </button>)}
        </div>
        <p className="mt-2 text-[11px] text-gray-500 dark:text-[#8eb698]">{isRTL ? 'لن تظهر قائمة العملاء حتى تختار نوع الرصيد أو تبحث عن زبون.' : 'Customers are shown only after you choose a balance filter or search.'}</p>
      </section>

      <section>
        <label htmlFor="financial-customer-search" className="mb-2 block text-xs font-bold">{isRTL ? 'البحث عن زبون' : 'Search customers'}</label>
        <div className="relative">
          <Search className={`absolute top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 ${isRTL ? 'right-3' : 'left-3'}`} />
          <input id="financial-customer-search" type="search" value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} placeholder={t('searchFinancialCustomerPlaceholder')} className={`w-full border-b border-gray-300 bg-transparent py-3 text-sm outline-none placeholder:text-gray-400 focus:border-emerald-600 dark:border-[#28584c] dark:text-[#daf1de] ${isRTL ? 'pr-9 pl-3' : 'pl-9 pr-3'}`} />
        </div>
      </section>

      <section aria-live="polite">
        <div className="mb-2 flex items-center justify-between border-b border-gray-200 pb-2 dark:border-[#14423b]">
          <h2 className="text-sm font-bold">{searchQuery.trim() ? (isRTL ? 'نتائج البحث' : 'Search results') : activeFilter ? filters.find((item) => item.id === activeFilter)?.label : (isRTL ? 'قائمة العملاء' : 'Customer list')}</h2>
          {!loading && (activeFilter || searchQuery.trim()) && <span className="text-[11px] text-gray-500">{customers.length} {isRTL ? 'عميل' : 'customers'}</span>}
        </div>
        {loading ? <p className="py-8 text-center text-xs text-gray-500">{isRTL ? 'جارٍ تحميل البيانات…' : 'Loading…'}</p>
          : !activeFilter && !searchQuery.trim() ? <div className="flex items-center gap-3 py-8 text-gray-500 dark:text-[#8eb698]"><Filter size={18} /><p className="text-xs">{t('financialsSelectPrompt')}</p></div>
          : customers.length === 0 ? <p className="py-8 text-center text-xs text-gray-500 dark:text-[#8eb698]">{t('noCustomersFound')}</p>
          : <div className="divide-y divide-gray-100 dark:divide-[#123d37]">{customers.map((customer) => {
            const balance = customer.currentBalanceMinor;
            const color = balance < 0 ? 'text-rose-600 dark:text-rose-400' : balance > 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-gray-500 dark:text-[#8eb698]';
            return <button key={customer.id} type="button" onClick={() => onSelectCustomer(customer.id)} className="flex w-full items-center justify-between gap-3 py-3 text-start hover:bg-gray-50 dark:hover:bg-[#0c312b]/50">
              <span className="min-w-0"><span className="block truncate text-sm font-semibold">{customer.name}</span><span className="mt-1 block text-[11px] text-gray-400">{customer.code}</span></span>
              <span className="flex shrink-0 items-center gap-2"><span className={`font-mono text-sm font-bold tabular-nums ${color}`}>{balance > 0 ? '+' : ''}{formatCurrency(balance)}</span>{isRTL ? <ChevronLeft size={16} className="text-gray-400" /> : <ChevronRight size={16} className="text-gray-400" />}</span>
            </button>;
          })}</div>}
      </section>
    </main>
  );
};
