import React, { useState } from "react";
import { ArrowLeft, ArrowRightLeft, Search, ShieldCheck, UserRound, ClipboardCheck, AlertTriangle, Loader2, CheckCircle2 } from "lucide-react";
import { useI18n } from "../../i18n/i18nContext";
import { invokeSupabaseRpc } from "../../services/supabase/client";
import { Button } from "../ui/Button";

type OrderMatch = {
  order_id:string; order_number:number; order_status:string; order_created_at:string;
  business_date:string; day_number:number; source_customer_id:string; source_customer_name:string;
  source_customer_phone?:string|null; item_count:number;
  items:Array<{id:string;device_name:string;status:string;operational_status:string;financial_status:string;payment_status:string;charge_minor:number;discount_minor:number;delivered_at?:string|null}>;
};
type CustomerMatch = {id:string;name:string;phone?:string|null;balance_minor:number;orders_count:number};
type TransferPreview = {
  order_id:string;order_number:number;business_date:string;order_status:string;
  source_customer_id:string;source_customer_name:string;target_customer_id:string;target_customer_name:string;
  items:Array<{id:string;device_name:string;status:string;operational_status:string;financial_status:string;payment_status:string;charge_minor:number;discount_minor:number;delivered_at?:string|null}>;
  remaining_order_charge_minor:number;source_balance_before_minor:number;target_balance_before_minor:number;
  payment_allocation_count:number;qr_submission_count:number;blockers:string[];preview_hash:string;
};
const money=(minor:number)=>((Number(minor||0)/100).toFixed(2)+" ₪");

export const OrderCustomerTransferPage:React.FC<{onBack:()=>void}>=({onBack})=>{
 const {locale}=useI18n(); const ar=locale==="ar";
 const [orderNumber,setOrderNumber]=useState("");
 const [orders,setOrders]=useState<OrderMatch[]>([]);
 const [selectedOrderId,setSelectedOrderId]=useState("");
 const [customerQuery,setCustomerQuery]=useState("");
 const [customers,setCustomers]=useState<CustomerMatch[]>([]);
 const [target,setTarget]=useState<CustomerMatch|null>(null);
 const [preview,setPreview]=useState<TransferPreview|null>(null);
 const [reason,setReason]=useState("");
 const [bin,setBin]=useState("");
 const [loading,setLoading]=useState(false);
 const [searchingCustomers,setSearchingCustomers]=useState(false);
 const [executing,setExecuting]=useState(false);
 const [error,setError]=useState("");
 const [success,setSuccess]=useState<any>(null);
 const [operationId,setOperationId]=useState<string|null>(null);
 const selectedOrder=orders.find(o=>o.order_id===selectedOrderId)||null;

 const lookupOrders=async(preserveSuccess=false)=>{
  const n=Number(orderNumber);
  if(!Number.isSafeInteger(n)||n<1){setError(ar?"أدخل رقم طلب صحيحًا.":"Enter a valid order number.");return;}
  setLoading(true);setError("");if(!preserveSuccess)setSuccess(null);setOrders([]);setSelectedOrderId("");setPreview(null);setTarget(null);setCustomers([]);
  try{
   const r=await invokeSupabaseRpc<any>("admin_lookup_orders_for_customer_transfer",{p_order_number:n});
   if(r.error)throw new Error(r.error);
   const rows=Array.isArray(r.data?.orders)?r.data.orders:[];
   setOrders(rows);
   if(rows.length===1)setSelectedOrderId(rows[0].order_id);
   if(!rows.length)setError(ar?"لم يتم العثور على طلب بهذا الرقم.":"No order found with that number.");
  }catch(e:any){setError(e?.message||"تعذر البحث عن الطلب.");}
  finally{setLoading(false);}
 };
 const searchCustomers=async()=>{
  if(customerQuery.trim().length<2){setError(ar?"اكتب حرفين على الأقل للبحث عن العميل.":"Enter at least two characters to search.");return;}
  setSearchingCustomers(true);setError("");setCustomers([]);setTarget(null);setPreview(null);
  try{
   const r=await invokeSupabaseRpc<any>("admin_search_customers_for_order_transfer",{p_query:customerQuery.trim()});
   if(r.error)throw new Error(r.error);
   setCustomers(Array.isArray(r.data?.customers)?r.data.customers:[]);
  }catch(e:any){setError(e?.message||"تعذر البحث عن العميل.");}
  finally{setSearchingCustomers(false);}
 };
 const makePreview=async()=>{
  if(!selectedOrder||!target)return;
  setLoading(true);setError("");setSuccess(null);setOperationId(null);
  try{
   const r=await invokeSupabaseRpc<TransferPreview>("admin_preview_order_customer_transfer",{p_order_id:selectedOrder.order_id,p_target_customer_id:target.id});
   if(r.error)throw new Error(r.error);
   if(!r.data?.preview_hash)throw new Error("INVALID_TRANSFER_PREVIEW");
   setPreview(r.data);
  }catch(e:any){setPreview(null);setError(e?.message||"تعذرت معاينة النقل.");}
  finally{setLoading(false);}
 };
 const execute=async()=>{
  if(!preview||preview.blockers.length||reason.trim().length<3||bin.trim().length<4||executing)return;
  setExecuting(true);setError("");setSuccess(null);
  const enteredBin=bin;setBin("");
  const stableOperationId=operationId||globalThis.crypto?.randomUUID?.();
  if(!stableOperationId){setError("SECURE_OPERATION_ID_UNAVAILABLE");setExecuting(false);return;}
  setOperationId(stableOperationId);
  try{
   const verified=await invokeSupabaseRpc<any>("verify_admin_bin_with_attempt_tracking",{p_bin:enteredBin});
   if(verified.error)throw new Error(verified.error);
   if(!(verified.data?.success===true||verified.data?.verified===true))throw new Error(verified.data?.error||"BIN_VERIFICATION_FAILED");
   const r=await invokeSupabaseRpc<any>("admin_execute_order_customer_transfer",{
    p_order_id:preview.order_id,p_target_customer_id:preview.target_customer_id,
    p_reason:reason.trim(),p_preview_hash:preview.preview_hash,p_operation_id:stableOperationId
   });
   if(r.error)throw new Error(r.error);
   if(!r.data?.ok||r.data?.status!=="COMPLETED")throw new Error(r.data?.message||"TRANSFER_NOT_CONFIRMED");
   setSuccess(r.data);setPreview(null);setOperationId(null);setReason("");setTarget(null);setCustomers([]);
   await lookupOrders(true);
  }catch(e:any){setError(e?.message||"تعذر إتمام نقل الطلب. أعد التحقق من BIN قبل المحاولة مجددًا.");}
  finally{setBin("");setExecuting(false);}
 };

 return <div className="max-w-3xl mx-auto px-4 sm:px-6 pb-24 space-y-5" dir={ar?"rtl":"ltr"}>
  <div className="flex items-center gap-3 pt-2">
   <button type="button" onClick={onBack} className="w-9 h-9 rounded-xl border border-gray-200 dark:border-[#17463e] flex items-center justify-center"><ArrowLeft className="w-4 h-4"/></button>
   <div className="min-w-0 flex-1"><h1 className="text-xl font-bold text-gray-900 dark:text-[#daf1de]">{ar?"نقل الطلب":"Transfer Order"}</h1><p className="text-xs text-gray-500 dark:text-[#8eb698] mt-1">{ar?"نقل ملكية الطلب وآثاره المالية إلى العميل الصحيح":"Move order ownership and its financial impact to the correct customer"}</p></div>
   <ArrowRightLeft className="w-6 h-6 text-emerald-600"/>
  </div>
  <div className="rounded-2xl border border-amber-300/70 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/20 p-3 text-xs leading-5 text-amber-900 dark:text-amber-200">
   {ar?"النقل عملية مالية حساسة. لا تُعدّل القيود الأصلية؛ تُسجّل قيود عكس وإعادة تحميل مرتبطة بالطلب. الطلبات التي عليها دفعات موزعة أو سجلات دفع QR أو تأثير على هدف نشط أو مكتمل ستتوقف للمراجعة.":"This is a sensitive financial operation. Original ledger rows remain immutable; linked reversal and rebooking entries are added. Orders with payment allocations, QR payment records, or active/completed goal impact are blocked for review."}
  </div>
  <section className="rounded-2xl border border-gray-200 dark:border-[#17463e] bg-white dark:bg-[#08231f] p-4 space-y-3">
   <label className="block text-sm font-semibold">{ar?"1. رقم الطلب":"1. Order number"}</label>
   <div className="flex gap-2">
    <input inputMode="numeric" value={orderNumber} onChange={e=>setOrderNumber(e.target.value.replace(/[^0-9]/g,""))} placeholder={ar?"مثال: 16":"e.g. 16"} className="min-w-0 flex-1 rounded-xl border border-gray-200 dark:border-[#17463e] bg-transparent px-3 py-2 text-sm outline-none"/>
    <Button type="button" onClick={()=>void lookupOrders()} disabled={loading||!orderNumber}><Search className="w-4 h-4"/> {ar?"بحث":"Search"}</Button>
   </div>
   {orders.length>0&&<div className="space-y-2">
    <p className="text-xs text-gray-500 dark:text-[#8eb698]">{ar?"اختر الطلب الصحيح؛ قد يتكرر الرقم في أيام مختلفة.":"Select the correct order; numbers can repeat on different days."}</p>
    {orders.map(o=><button key={o.order_id} type="button" onClick={()=>{setSelectedOrderId(o.order_id);setPreview(null);setTarget(null);setSuccess(null);}} className={"w-full text-start rounded-xl border p-3 "+(selectedOrderId===o.order_id?"border-emerald-500 bg-emerald-50/60 dark:bg-emerald-950/20":"border-gray-200 dark:border-[#17463e]")}>
     <div className="flex justify-between gap-2"><span className="font-bold text-sm">{ar?"طلب":"Order"} #{o.order_number} · {o.business_date}</span><span className="text-xs text-gray-500">{ar?"يوم":"Day"} {o.day_number}</span></div>
     <div className="mt-1 text-xs">{ar?"العميل الحالي: ":"Current customer: "}<b>{o.source_customer_name}</b></div>
     <div className="mt-1 text-xs text-gray-500">{o.items.map(i=>i.device_name).join("، ")} · {o.item_count} {ar?"عنصر":"items"}</div>
    </button>)}
   </div>}
  </section>
  {selectedOrder&&<section className="rounded-2xl border border-gray-200 dark:border-[#17463e] bg-white dark:bg-[#08231f] p-4 space-y-3">
   <label className="block text-sm font-semibold">{ar?"2. اختر العميل الصحيح":"2. Choose the correct customer"}</label>
   <div className="flex gap-2">
    <input value={customerQuery} onChange={e=>setCustomerQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();void searchCustomers();}}} placeholder={ar?"اسم العميل أو رقم الهاتف":"Customer name or phone"} className="min-w-0 flex-1 rounded-xl border border-gray-200 dark:border-[#17463e] bg-transparent px-3 py-2 text-sm outline-none"/>
    <Button type="button" variant="outline" onClick={searchCustomers} disabled={searchingCustomers}><Search className="w-4 h-4"/></Button>
   </div>
   {customers.map(c=><button key={c.id} type="button" onClick={()=>{setTarget(c);setPreview(null);setSuccess(null);}} className={"w-full text-start rounded-xl border p-3 "+(target?.id===c.id?"border-emerald-500 bg-emerald-50/60 dark:bg-emerald-950/20":"border-gray-200 dark:border-[#17463e]")}>
    <div className="flex items-center gap-2"><UserRound className="w-4 h-4 text-emerald-600"/><b className="text-sm">{c.name}</b></div>
    <div className="text-xs text-gray-500 mt-1">{c.phone||"—"} · {ar?"الرصيد":"Balance"}: {money(c.balance_minor)} · {c.orders_count} {ar?"طلب":"orders"}</div>
   </button>)}
   {target&&<div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900 p-3 text-sm">{ar?"العميل المستهدف: ":"Target customer: "}<b>{target.name}</b></div>}
   <Button type="button" className="w-full" onClick={makePreview} disabled={!target||loading}>{loading?<Loader2 className="w-4 h-4 animate-spin"/>:<ClipboardCheck className="w-4 h-4"/>}{ar?"معاينة النقل":"Preview transfer"}</Button>
  </section>}
  {preview&&<section className="rounded-2xl border border-gray-200 dark:border-[#17463e] bg-white dark:bg-[#08231f] p-4 space-y-3">
   <h2 className="font-bold text-sm">{ar?"3. مراجعة قبل التنفيذ":"3. Review before execution"}</h2>
   <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
    <div className="rounded-xl border border-gray-200 dark:border-[#17463e] p-3"><div className="text-xs text-gray-500">{ar?"من العميل":"From customer"}</div><b className="text-sm">{preview.source_customer_name}</b><div className="text-xs mt-1">{ar?"الرصيد الحالي":"Current balance"}: {money(preview.source_balance_before_minor)}</div></div>
    <div className="rounded-xl border border-emerald-300 dark:border-emerald-800 p-3"><div className="text-xs text-gray-500">{ar?"إلى العميل":"To customer"}</div><b className="text-sm">{preview.target_customer_name}</b><div className="text-xs mt-1">{ar?"الرصيد الحالي":"Current balance"}: {money(preview.target_balance_before_minor)}</div></div>
   </div>
   <div className="rounded-xl bg-gray-50 dark:bg-[#041714] p-3 text-sm"><b>{ar?"الطلب":"Order"} #{preview.order_number}</b> · {preview.business_date}<div className="mt-2 space-y-1">{preview.items.map(i=><div key={i.id} className="flex justify-between gap-2 text-xs"><span>{i.device_name} · {i.status}</span><span>{money(i.charge_minor)}</span></div>)}</div><div className="border-t border-gray-200 dark:border-[#17463e] mt-2 pt-2 flex justify-between font-bold text-sm"><span>{ar?"الرسوم المتبقية التي ستنتقل":"Remaining charge to reclassify"}</span><span>{money(preview.remaining_order_charge_minor)}</span></div></div>
   {preview.blockers.length>0&&<div className="rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/20 p-3 space-y-1"><div className="flex items-center gap-2 font-bold text-sm text-red-700 dark:text-red-300"><AlertTriangle className="w-4 h-4"/>{ar?"لا يمكن نقل هذا الطلب حاليًا":"This order cannot be transferred yet"}</div>{preview.blockers.map((b,i)=><p key={i} className="text-xs text-red-700 dark:text-red-300">{b}</p>)}</div>}
   {preview.blockers.length===0&&<>
    <label className="block text-xs font-semibold">{ar?"سبب النقل (إلزامي)":"Reason for transfer (required)"}</label>
    <textarea value={reason} onChange={e=>setReason(e.target.value)} maxLength={500} rows={2} placeholder={ar?"مثال: تم إنشاء العميل المكرر بالخطأ بواسطة سارة":"e.g. Duplicate customer was mistakenly created by Sarah"} className="w-full rounded-xl border border-gray-200 dark:border-[#17463e] bg-transparent px-3 py-2 text-sm outline-none"/>
    <label className="block text-xs font-semibold">{ar?"رمز BIN للتأكيد الأمني":"Security BIN confirmation"}</label>
    <input type="password" inputMode="numeric" autoComplete="off" value={bin} onChange={e=>setBin(e.target.value)} placeholder="••••" className="w-full rounded-xl border border-gray-200 dark:border-[#17463e] bg-transparent px-3 py-2 text-sm outline-none"/>
    <p className="text-[11px] text-gray-500">{ar?"سيتم التحقق من BIN على الخادم، ولن يُحفظ في سجل العملية.":"BIN is verified server-side and is never stored in the operation audit."}</p>
    <Button type="button" className="w-full" onClick={execute} disabled={executing||reason.trim().length<3||bin.trim().length<4}>{executing?<Loader2 className="w-4 h-4 animate-spin"/>:<ShieldCheck className="w-4 h-4"/>}{ar?"تأكيد نقل الطلب":"Confirm order transfer"}</Button>
   </>}
  </section>}
  {error&&<div role="alert" className="rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-3 text-xs text-red-700 dark:text-red-300">{error}</div>}
  {success&&<div className="rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/20 p-4 space-y-2"><div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-300 font-bold"><CheckCircle2 className="w-5 h-5"/>{ar?"تم نقل الطلب بنجاح":"Order transferred successfully"}</div><p className="text-xs">{ar?"تم نقل الطلب إلى ":"Order moved to "}<b>{success.target_customer_name}</b>. {ar?"قيمة الرسوم المعاد تصنيفها: ":"Reclassified charge: "}{money(success.reclassified_charge_minor)}.</p></div>}
 </div>;
};
