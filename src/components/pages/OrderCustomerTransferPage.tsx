import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowRightLeft, Search, ShieldCheck, UserRound, Loader2, CheckCircle2, AlertTriangle } from "lucide-react";
import { useI18n } from "../../i18n/i18nContext";
import { invokeSupabaseRpc } from "../../services/supabase/client";
import { Button } from "../ui/Button";
import { getDaysList, getOrdersForDay, useStoreSubscription, UIDayOrderDetail, UIDaySummary } from "./dayOrdersStore";

type CustomerMatch = { id:string; name:string; phone?:string|null; balance_minor:number; orders_count:number };
type TransferPreview = {
  order_id:string; order_number:number; business_date:string; order_status:string;
  source_customer_id:string; source_customer_name:string; target_customer_id:string; target_customer_name:string;
  items:Array<{id:string;device_name:string;status:string;operational_status:string;financial_status:string;payment_status:string;charge_minor:number;discount_minor:number;delivered_at?:string|null}>;
  remaining_order_charge_minor:number; source_balance_before_minor:number; target_balance_before_minor:number;
  payment_allocation_count:number; qr_submission_count:number; blockers:string[]; preview_hash:string;
};
const money=(minor:number)=>((Number(minor||0)/100).toFixed(2)+" ₪");

type Screen = "days" | "day" | "customer" | "confirm";

export const OrderCustomerTransferPage:React.FC<{onBack:()=>void}>=({onBack})=>{
  const {locale,formatDate,formatWeekday}=useI18n();
  const ar=locale==="ar";
  const storeVersion=useStoreSubscription(["businessDays","orders","orderItems"]);
  const [screen,setScreen]=useState<Screen>("days");
  const [days,setDays]=useState<UIDaySummary[]>([]);
  const [loadingDays,setLoadingDays]=useState(true);
  const [selectedDay,setSelectedDay]=useState<UIDaySummary|null>(null);
  const [orders,setOrders]=useState<UIDayOrderDetail[]>([]);
  const [selectedOrder,setSelectedOrder]=useState<UIDayOrderDetail|null>(null);
  const [customerQuery,setCustomerQuery]=useState("");
  const [customers,setCustomers]=useState<CustomerMatch[]>([]);
  const [target,setTarget]=useState<CustomerMatch|null>(null);
  const [preview,setPreview]=useState<TransferPreview|null>(null);
  const [reason,setReason]=useState(ar?"تصحيح العميل المرتبط بالطلب":"Correct the customer assigned to this order");
  const [bin,setBin]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [success,setSuccess]=useState("");

  const loadDays=useCallback(async()=>{
    setLoadingDays(true);
    try{setDays(await getDaysList());}
    catch(e:any){setError(e?.message||"تعذر تحميل الأيام");}
    finally{setLoadingDays(false);}
  },[]);
  useEffect(()=>{void loadDays();},[loadDays,storeVersion]);

  const loadDayOrders=useCallback(async(dayId:string)=>{
    setBusy(true);setError("");
    try{
      const rows=await getOrdersForDay(dayId,locale);
      const sorted=[...rows].sort((a,b)=>{
        const av=Number.isInteger(a.orderNumber)&&a.orderNumber>0;
        const bv=Number.isInteger(b.orderNumber)&&b.orderNumber>0;
        if(av!==bv)return av?-1:1;
        return av?(b.orderNumber-a.orderNumber):(Date.parse(b.createdAt||"")||0)-(Date.parse(a.createdAt||"")||0);
      });
      setOrders(sorted);
    }catch(e:any){setError(e?.message||"تعذر تحميل طلبات اليوم");setOrders([]);}
    finally{setBusy(false);}
  },[locale]);

  useEffect(()=>{if(selectedDay?.id&&screen==="day")void loadDayOrders(selectedDay.id);},[selectedDay?.id,screen,loadDayOrders,storeVersion]);

  const openDay=(day:UIDaySummary)=>{
    setSelectedDay(day);setSelectedOrder(null);setSuccess("");setError("");setScreen("day");
  };
  const openTransfer=(order:UIDayOrderDetail)=>{
    setSelectedOrder(order);setCustomerQuery("");setCustomers([]);setTarget(null);setPreview(null);setError("");setSuccess("");setScreen("customer");
  };
  const searchCustomers=async()=>{
    if(customerQuery.trim().length<2){setError(ar?"اكتب حرفين على الأقل للبحث عن العميل.":"Enter at least two characters.");return;}
    setBusy(true);setError("");setCustomers([]);setTarget(null);
    try{
      const r=await invokeSupabaseRpc<any>("admin_search_customers_for_order_transfer",{p_query:customerQuery.trim()});
      if(r.error)throw new Error(r.error);
      setCustomers(Array.isArray(r.data?.customers)?r.data.customers:[]);
      if(!Array.isArray(r.data?.customers)||r.data.customers.length===0)setError(ar?"لم يتم العثور على عملاء مطابقين.":"No matching customers found.");
    }catch(e:any){setError(e?.message||"تعذر البحث عن العميل.");}
    finally{setBusy(false);}
  };
  const goToConfirm=async()=>{
    if(!selectedOrder||!target)return;
    setBusy(true);setError("");setPreview(null);
    try{
      const r=await invokeSupabaseRpc<TransferPreview>("admin_preview_order_customer_transfer",{p_order_id:selectedOrder.id,p_target_customer_id:target.id});
      if(r.error)throw new Error(r.error);
      if(!r.data?.preview_hash)throw new Error("INVALID_TRANSFER_PREVIEW");
      setPreview(r.data);setScreen("confirm");
    }catch(e:any){setError(e?.message||"تعذرت معاينة النقل.");}
    finally{setBusy(false);}
  };
  const execute=async()=>{
    if(!preview||preview.blockers.length||reason.trim().length<3||bin.trim().length<4||busy)return;
    setBusy(true);setError("");
    const enteredBin=bin;setBin("");
    const operationId=globalThis.crypto?.randomUUID?.();
    if(!operationId){setError("SECURE_OPERATION_ID_UNAVAILABLE");setBusy(false);return;}
    try{
      const verified=await invokeSupabaseRpc<any>("verify_admin_bin_with_attempt_tracking",{p_bin:enteredBin});
      if(verified.error)throw new Error(verified.error);
      if(!(verified.data?.success===true||verified.data?.verified===true))throw new Error(verified.data?.error||"BIN_VERIFICATION_FAILED");
      const r=await invokeSupabaseRpc<any>("admin_execute_order_customer_transfer",{
        p_order_id:preview.order_id,p_target_customer_id:preview.target_customer_id,
        p_reason:reason.trim(),p_preview_hash:preview.preview_hash,p_operation_id:operationId
      });
      if(r.error)throw new Error(r.error);
      if(!r.data?.ok||r.data?.status!=="COMPLETED")throw new Error(r.data?.message||"TRANSFER_NOT_CONFIRMED");
      setSuccess(ar?`تمت مبادلة الطلب #${selectedOrder?.orderNumber} ونُسب الآن إلى ${r.data.target_customer_name||preview.target_customer_name}.`:`Order #${selectedOrder?.orderNumber} is now assigned to ${r.data.target_customer_name||preview.target_customer_name}.`);
      setPreview(null);setTarget(null);setCustomers([]);setCustomerQuery("");setReason(ar?"تصحيح العميل المرتبط بالطلب":"Correct the customer assigned to this order");
      setScreen("day");
      if(selectedDay?.id)await loadDayOrders(selectedDay.id);
    }catch(e:any){setError(e?.message||"تعذر إتمام المبادلة. تحقق من BIN وحاول مجددًا.");}
    finally{setBin("");setBusy(false);}
  };

  const heading=selectedDay?formatWeekday(selectedDay.date)+" · "+formatDate(selectedDay.date):"";
  const back=()=>{
    setError("");
    if(screen==="confirm"){setScreen("customer");return;}
    if(screen==="customer"){setScreen("day");return;}
    if(screen==="day"){setScreen("days");setSelectedDay(null);setSelectedOrder(null);return;}
    onBack();
  };

  return <div className="max-w-3xl mx-auto px-4 sm:px-6 py-5 pb-24 space-y-5 text-gray-900 dark:text-[#daf1de]" dir={ar?"rtl":"ltr"}>
    <header className="flex items-center gap-3 border-b border-gray-200 dark:border-[#17463e] pb-4">
      <button type="button" onClick={back} aria-label={ar?"رجوع":"Back"} className="w-10 h-10 shrink-0 rounded-lg border border-gray-200 dark:border-[#17463e] flex items-center justify-center"><ArrowLeft className="w-4 h-4"/></button>
      <div className="min-w-0 flex-1">
        <h1 className="text-xl font-bold">{screen==="days"?(ar?"مبادلة طلبات العملاء":"Customer order transfer"):screen==="day"?heading:screen==="customer"?(ar?"اختيار العميل الجديد":"Choose replacement customer"):(ar?"تأكيد المبادلة":"Confirm transfer")}</h1>
        <p className="text-xs text-gray-500 dark:text-[#8eb698] mt-1">{screen==="days"?(ar?"اختر يوم العمل لعرض طلباته":"Choose a business day to view its orders"):screen==="day"?(ar?"طلبات هذا اليوم مرتبة حسب تسلسل الطلبات":"Orders for this day, in order sequence"):screen==="customer"?(ar?`الطلب #${selectedOrder?.orderNumber} · العميل الحالي: ${selectedOrder?.customerName}`:`Order #${selectedOrder?.orderNumber} · Current customer: ${selectedOrder?.customerName}`):(ar?"راجع بيانات النقل ثم أدخل BIN":"Review the transfer and enter your security BIN")}</p>
      </div>
      <ArrowRightLeft className="w-6 h-6 text-emerald-600 shrink-0"/>
    </header>

    {screen==="days"&&<section className="divide-y divide-gray-200 dark:divide-[#17463e] border-y border-gray-200 dark:border-[#17463e]">
      {loadingDays?<div className="py-12 text-center"><Loader2 className="w-5 h-5 animate-spin mx-auto"/></div>:days.length===0?<p className="py-12 text-center text-sm text-gray-500">{ar?"لا توجد أيام عمل.":"No business days found."}</p>:days.map(day=><button key={day.id} type="button" onClick={()=>openDay(day)} className="w-full flex items-center justify-between gap-3 py-4 px-2 text-start hover:bg-gray-50 dark:hover:bg-[#0a2f29]/60">
        <div><div className="font-semibold">{formatWeekday(day.date)}</div><div className="text-xs text-gray-500 mt-1">{formatDate(day.date)}</div></div>
        <div className="text-end text-xs text-gray-500"><div>{day.orderCount} {ar?"طلب":"orders"}</div><div className="mt-1">{day.isClosed?(ar?"مغلق":"Closed"):(ar?"مفتوح":"Open")}</div></div>
      </button>)}
    </section>}

    {screen==="day"&&<section className="space-y-1">
      {success&&<div className="flex items-center gap-2 p-3 mb-3 border-b border-emerald-300 text-sm text-emerald-700 dark:text-emerald-300"><CheckCircle2 className="w-5 h-5 shrink-0"/>{success}</div>}
      {busy&&orders.length===0?<div className="py-10 text-center"><Loader2 className="w-5 h-5 animate-spin mx-auto"/></div>:orders.length===0?<p className="py-12 text-center text-sm text-gray-500">{ar?"لا توجد طلبات في هذا اليوم.":"No orders for this day."}</p>:<div className="divide-y divide-gray-200 dark:divide-[#17463e] border-y border-gray-200 dark:border-[#17463e]">
        {orders.map(order=><div key={order.id} className="min-h-14 flex items-center gap-3 py-3 px-1">
          <div className="min-w-0 flex-1"><div className="text-xs text-gray-500">#{order.orderNumber>0?order.orderNumber:"—"}</div><div className="font-semibold text-sm truncate">{order.customerName}</div></div>
          <button type="button" onClick={()=>openTransfer(order)} className="shrink-0 text-sm font-semibold text-emerald-700 dark:text-emerald-300 px-3 py-2 rounded-lg border border-emerald-300 dark:border-emerald-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/30">{ar?"مبادلة":"Transfer"}</button>
        </div>)}
      </div>}
    </section>}

    {screen==="customer"&&<section className="space-y-4">
      <div className="flex gap-2">
        <input value={customerQuery} onChange={e=>setCustomerQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();void searchCustomers();}}} placeholder={ar?"اكتب اسم العميل أو رقم هاتفه":"Search customer name or phone"} className="min-w-0 flex-1 rounded-lg border border-gray-300 dark:border-[#17463e] bg-transparent px-3 py-3 text-sm outline-none focus:border-emerald-500"/>
        <Button type="button" onClick={searchCustomers} disabled={busy}><Search className="w-4 h-4"/>{ar?"بحث":"Search"}</Button>
      </div>
      <div className="divide-y divide-gray-200 dark:divide-[#17463e] border-y border-gray-200 dark:border-[#17463e]">
        {customers.map(c=><button key={c.id} type="button" onClick={()=>setTarget(c)} className={"w-full flex items-center justify-between gap-3 py-3 px-2 text-start "+(target?.id===c.id?"bg-emerald-50 dark:bg-emerald-950/30":"")}>
          <div className="flex items-center gap-2 min-w-0"><UserRound className="w-4 h-4 shrink-0 text-emerald-600"/><div className="min-w-0"><div className="font-semibold text-sm truncate">{c.name}</div><div className="text-xs text-gray-500">{c.phone||"—"} · {ar?"الرصيد":"Balance"}: {money(c.balance_minor)}</div></div></div>
          {target?.id===c.id&&<CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0"/>}
        </button>)}
      </div>
      {target&&<p className="text-sm">{ar?"العميل المختار: ":"Selected customer: "}<b>{target.name}</b></p>}
      <Button block onClick={goToConfirm} disabled={!target||busy}>{busy?<Loader2 className="w-4 h-4 animate-spin"/>:null}{ar?"التالي":"Next"}</Button>
    </section>}

    {screen==="confirm"&&preview&&<section className="space-y-4">
      <div className="text-sm border-y border-gray-200 dark:border-[#17463e] py-3 space-y-2">
        <div className="flex justify-between gap-3"><span className="text-gray-500">{ar?"رقم الطلب":"Order"}</span><b>#{preview.order_number}</b></div>
        <div className="flex justify-between gap-3"><span className="text-gray-500">{ar?"من العميل":"From"}</span><b>{preview.source_customer_name}</b></div>
        <div className="flex justify-between gap-3"><span className="text-gray-500">{ar?"إلى العميل":"To"}</span><b>{preview.target_customer_name}</b></div>
        <div className="flex justify-between gap-3"><span className="text-gray-500">{ar?"المبلغ المتبقي المنقول":"Charge to reclassify"}</span><b>{money(preview.remaining_order_charge_minor)}</b></div>
      </div>
      {preview.blockers.length>0?<div className="p-3 border border-red-300 dark:border-red-900 text-sm text-red-700 dark:text-red-300 space-y-2"><div className="flex gap-2 items-center font-bold"><AlertTriangle className="w-4 h-4"/>{ar?"لا يمكن نقل هذا الطلب":"Transfer blocked"}</div>{preview.blockers.map((b,i)=><p key={i}>{b}</p>)}</div>:<>
        <label className="block text-sm font-semibold">{ar?"سبب المبادلة":"Reason for transfer"}</label>
        <textarea value={reason} onChange={e=>setReason(e.target.value)} rows={2} maxLength={500} className="w-full rounded-lg border border-gray-300 dark:border-[#17463e] bg-transparent px-3 py-2 text-sm"/>
        <label className="block text-sm font-semibold">{ar?"رمز BIN للتأكيد":"Security BIN"}</label>
        <input type="password" inputMode="numeric" autoComplete="off" value={bin} onChange={e=>setBin(e.target.value)} placeholder="••••" className="w-full rounded-lg border border-gray-300 dark:border-[#17463e] bg-transparent px-3 py-3 text-sm"/>
        <p className="text-xs text-gray-500">{ar?"يتم التحقق من BIN على الخادم ولا يُحفظ في سجل العملية.":"BIN is verified server-side and is not stored in the audit log."}</p>
        <Button block onClick={execute} disabled={busy||reason.trim().length<3||bin.trim().length<4}>{busy?<Loader2 className="w-4 h-4 animate-spin"/>:<ShieldCheck className="w-4 h-4"/>}{ar?"تأكيد المبادلة":"Confirm transfer"}</Button>
      </>}
    </section>}

    {error&&<div role="alert" className="p-3 border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/20 text-sm text-red-700 dark:text-red-300">{error}</div>}
  </div>;
};
