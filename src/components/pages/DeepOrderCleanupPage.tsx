import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ArrowLeft, CalendarDays, CheckCircle2, ChevronDown, ChevronUp, Loader2, LockKeyhole, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { useI18n } from "../../i18n/i18nContext";
import { invokeSupabaseRpc } from "../../services/supabase/client";
import { Button } from "../ui/Button";

type Item = { id:string; item_sequence:number; device_name:string; status:string; operational_status:string; financial_status:string; final_charge_minor:number; delivered_at?:string|null; has_charger?:boolean };
type Order = { id:string; display_number:number; status:string; customer_id:string; customer_name:string; created_at:string; delivered_at?:string|null; deleted_at?:string|null; items:Item[] };
type Preview = { preview_hash:string; order_ids:string[]; item_ids:string[]; charge_reversal_minor:number; allocation_count:number; allocation_amount_minor:number; payments_preserved:boolean; goal_bonus_reversal_minor:number; goal_bonus_award_minor:number; net_balance_adjustment_minor:number; goal_effects:Array<{goal_id:string;customer_name:string;status:string;target_quantity:number;current_progress:number;removed_progress:number;remaining_progress:number;requires_bonus_reversal:boolean;remaining_bonus_reversal_minor:number;will_complete_active_goal:boolean;bonus_to_be_awarded_minor:number;will_fail_active_goal:boolean}>; blockers:string[] };
const localDate = () => { const d=new Date(); return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); };
const money = (minor:number) => (Number(minor||0)/100).toFixed(2)+" ₪";

export const DeepOrderCleanupPage: React.FC<{onBack:()=>void}> = ({onBack}) => {
 const {locale}=useI18n(); const ar=locale==="ar";
 const [date,setDate]=useState(localDate); const [orders,setOrders]=useState<Order[]>([]);
 const [orderIds,setOrderIds]=useState<string[]>([]); const [itemIds,setItemIds]=useState<string[]>([]);
 const [preview,setPreview]=useState<Preview|null>(null); const [reason,setReason]=useState(""); const [pendingOperationId,setPendingOperationId]=useState<string|null>(null);
 const [bin,setBin]=useState(""); const [showBin,setShowBin]=useState(false);
 const [expanded,setExpanded]=useState<string[]>([]); const [loading,setLoading]=useState(false);
 const [previewing,setPreviewing]=useState(false); const [executing,setExecuting]=useState(false);
 const [error,setError]=useState(""); const [success,setSuccess]=useState<any>(null);
 const selectedCount=orderIds.length+itemIds.length;

 const loadDay=useCallback(async(preserveSuccess=false)=>{
  setLoading(true);setError("");if(!preserveSuccess){setSuccess(null);setPendingOperationId(null);}setPreview(null);
  try {
   const r=await invokeSupabaseRpc<any>("admin_get_day_orders_for_cleanup",{p_business_date:date});
   if(r.error) throw new Error(r.error);
   if(!r.data) throw new Error("EMPTY_SERVER_RESPONSE");
   setOrders(Array.isArray(r.data.orders)?r.data.orders:[]);
   setOrderIds([]);setItemIds([]);setExpanded([]);
  } catch(e:any){setOrders([]);setError(e?.message||"تعذر تحميل طلبات اليوم");}
  finally{setLoading(false);}
 },[date]);
 useEffect(()=>{void loadDay();},[loadDay]);

 const toggleOrder=(order:Order)=>{
  setPendingOperationId(null);setOrderIds(old=>old.includes(order.id)?old.filter(x=>x!==order.id):[...old,order.id]);
  setItemIds(old=>old.filter(x=>!order.items.some(i=>i.id===x)));
  setPreview(null);setSuccess(null);
 };
 const toggleItem=(order:Order,item:Item)=>{
  setPendingOperationId(null);
  if(orderIds.includes(order.id)){
   setOrderIds(old=>old.filter(x=>x!==order.id));
   setItemIds(old=>[...old.filter(x=>!order.items.some(i=>i.id===x)),...order.items.filter(i=>i.id!==item.id).map(i=>i.id)]);
  }else setItemIds(old=>old.includes(item.id)?old.filter(x=>x!==item.id):[...old,item.id]);
  setPreview(null);setSuccess(null);
 };
 const runPreview=async()=>{
  if(!selectedCount)return;setPreviewing(true);setError("");setSuccess(null);
  try{
   const r=await invokeSupabaseRpc<Preview>("admin_preview_order_cleanup",{p_business_date:date,p_order_ids:orderIds,p_item_ids:itemIds});
   if(r.error)throw new Error(r.error);if(!r.data?.preview_hash)throw new Error("INVALID_CLEANUP_PREVIEW");
   setPreview(r.data);
  }catch(e:any){setPreview(null);setError(e?.message||"تعذر إعداد المعاينة");}
  finally{setPreviewing(false);}
 };
 const execute=async()=>{
  if(!preview||preview.blockers?.length||reason.trim().length<3||bin.trim().length<4)return;
  setExecuting(true);setError("");const enteredBin=bin;setBin("");
  try{
   const verified=await invokeSupabaseRpc<any>("verify_admin_bin_with_attempt_tracking",{p_bin:enteredBin});
   if(verified.error)throw new Error(verified.error);
   if(!(verified.data?.success===true||verified.data?.verified===true))throw new Error(verified.data?.error||"BIN_VERIFICATION_FAILED");
   const operationId=pendingOperationId||globalThis.crypto?.randomUUID?.();if(!operationId)throw new Error("SECURE_OPERATION_ID_UNAVAILABLE");setPendingOperationId(operationId);
   const result=await invokeSupabaseRpc<any>("admin_execute_order_cleanup",{
    p_business_date:date,p_order_ids:orderIds,p_item_ids:itemIds,p_reason:reason.trim(),
    p_preview_hash:preview.preview_hash,p_operation_id:operationId
   });
   if(result.error)throw new Error(result.error);if(!result.data?.ok)throw new Error(result.data?.message||"CLEANUP_NOT_CONFIRMED");
   setSuccess(result.data);setPendingOperationId(null);setPreview(null);setOrderIds([]);setItemIds([]);await loadDay(true);
  }catch(e:any){setError(e?.message||"تعذر إتمام التنظيف");}
  finally{setBin("");setShowBin(false);setExecuting(false);}
 };
 const clear=()=>{setOrderIds([]);setItemIds([]);setPreview(null);setSuccess(null);setPendingOperationId(null);};
 const toggleExpanded=(id:string)=>setExpanded(old=>old.includes(id)?old.filter(x=>x!==id):[...old,id]);

 return <div className="max-w-4xl mx-auto px-4 sm:px-6 pb-24 space-y-5" dir={ar?"rtl":"ltr"}>
  <div className="flex items-center gap-3 pt-2">
   <button type="button" onClick={onBack} className="w-9 h-9 rounded-xl border border-gray-200 dark:border-[#17463e] flex items-center justify-center"><ArrowLeft className="w-4 h-4"/></button>
   <div className="min-w-0 flex-1"><h1 className="text-xl font-bold text-gray-900 dark:text-[#daf1de]">{ar?"تنظيف الطلبات العميق":"Deep Order Cleanup"}</h1><p className="text-xs text-gray-500 dark:text-[#8eb698] mt-1">{ar?"حذف تشغيلي نهائي مع عكس مالي موثق وحماية الدفعات":"Permanent operational deletion with audited reversals and payment protection"}</p></div>
   <ShieldAlert className="w-6 h-6 text-amber-500"/>
  </div>
  <div className="rounded-2xl border border-amber-300/70 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/20 p-3 text-sm text-amber-900 dark:text-amber-200">
   {ar?"هذه الأداة تحذف الطلبات والعناصر المحددة فعليًا من السجلات التشغيلية. تبقى القيود المالية الأصلية والدفعات محفوظة، وتُضاف قيود عكس مرتبطة بها. لا يمكن التراجع عن الحذف التشغيلي.":"Selected orders and items are physically removed from operational records. Original ledger entries and payments remain with linked reversals. Operational deletion cannot be undone."}
  </div>
  <section className="rounded-2xl border border-gray-200 dark:border-[#17463e] bg-white dark:bg-[#08231f] p-4 space-y-3">
   <label className="block text-sm font-semibold">{ar?"يوم العمل":"Business day"}</label>
   <div className="flex flex-col sm:flex-row gap-2">
    <div className="flex-1 flex items-center gap-2 border border-gray-200 dark:border-[#17463e] rounded-xl px-3 py-2"><CalendarDays className="w-4 h-4 text-gray-500"/><input type="date" value={date} onChange={e=>{setPendingOperationId(null);setDate(e.target.value);}} className="w-full bg-transparent text-sm outline-none"/></div>
    <Button type="button" variant="outline" onClick={()=>loadDay()} disabled={loading}>{loading?<Loader2 className="w-4 h-4 animate-spin"/>:<RefreshCw className="w-4 h-4"/>}{ar?"تحميل الطلبات":"Load orders"}</Button>
   </div>
   <div className="text-xs text-gray-500 dark:text-[#8eb698]">{ar?"عدد الطلبات في هذا اليوم: ":"Orders on this day: "}{orders.length}</div>
  </section>
  <section className="space-y-3">
   <div className="flex items-center justify-between gap-2"><h2 className="font-bold text-gray-900 dark:text-[#daf1de]">{ar?"اختر الطلبات أو العناصر":"Select orders or individual items"}</h2><span className="text-xs text-gray-500">{ar?"المحدد: ":"Selected: "}{selectedCount}</span></div>
   {loading?<div className="py-10 text-center text-sm text-gray-500"><Loader2 className="w-5 h-5 animate-spin mx-auto mb-2"/>{ar?"جارٍ تحميل بيانات اليوم من الخادم…":"Loading authoritative day data…"}</div>:
    orders.length===0?<div className="rounded-xl border border-dashed border-gray-300 dark:border-[#17463e] p-6 text-center text-sm text-gray-500">{ar?"لا توجد طلبات تشغيلية لهذا اليوم.":"No operational orders for this day."}</div>:
    orders.map(order=>{
     const checked=orderIds.includes(order.id);const open=expanded.includes(order.id);
     return <article key={order.id} className="rounded-2xl border border-gray-200 dark:border-[#17463e] bg-white dark:bg-[#08231f] overflow-hidden">
      <div className="p-3 flex items-start gap-3">
       <input type="checkbox" checked={checked} onChange={()=>toggleOrder(order)} className="mt-1 w-4 h-4 accent-red-600"/>
       <div className="min-w-0 flex-1"><div className="font-semibold text-sm text-gray-900 dark:text-[#daf1de]">{ar?"طلب #":"Order #"}{order.display_number} — {order.customer_name}</div><div className="text-xs text-gray-500 dark:text-[#8eb698] mt-1">{order.items?.length||0} {ar?"عنصر · ":"items · "}{order.status}{order.deleted_at?<span className="ms-2 text-red-600 dark:text-red-300">{ar?"محذوف منطقيًا":"Soft-deleted"}</span>:null}</div></div>
       <button type="button" onClick={()=>toggleExpanded(order.id)} className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-[#123832]">{open?<ChevronUp className="w-4 h-4"/>:<ChevronDown className="w-4 h-4"/>}</button>
      </div>
      {open&&<div className="border-t border-gray-100 dark:border-[#17463e] divide-y divide-gray-100 dark:divide-[#17463e]">
       {order.items.map(item=><label key={item.id} className="px-4 py-3 flex items-center gap-3 text-sm">
        <input type="checkbox" checked={checked||itemIds.includes(item.id)} onChange={()=>toggleItem(order,item)} className="w-4 h-4 accent-red-600"/>
        <span className="flex-1 min-w-0 text-gray-800 dark:text-[#daf1de]">{item.device_name||((ar?"عنصر ":"Item ")+item.item_sequence)}</span>
        <span className="text-xs text-gray-500 tabular-nums">{money(item.final_charge_minor)}</span><span className="text-[10px] text-gray-500">{item.status}</span>
       </label>)}
      </div>}
     </article>;
    })}
   <div className="flex flex-wrap gap-2">
    <Button type="button" onClick={runPreview} disabled={!selectedCount||previewing||loading}>{previewing?<Loader2 className="w-4 h-4 animate-spin"/>:<CheckCircle2 className="w-4 h-4"/>}{ar?"معاينة الآثار قبل الحذف":"Preview consequences"}</Button>
    <Button type="button" variant="outline" onClick={clear} disabled={!selectedCount&&!preview}>{ar?"مسح التحديد":"Clear selection"}</Button>
   </div>
  </section>
  {preview&&<section className="rounded-2xl border border-gray-300 dark:border-[#28574e] bg-gray-50 dark:bg-[#061c18] p-4 space-y-4">
   <h2 className="font-bold text-gray-900 dark:text-[#daf1de]">{ar?"المعاينة المحاسبية والتشغيلية":"Operational & financial preview"}</h2>
   <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
    <div className="rounded-xl bg-white dark:bg-[#08231f] p-3"><div className="text-xs text-gray-500">{ar?"طلبات ستحذف":"Orders deleted"}</div><div className="text-xl font-bold">{preview.order_ids.length}</div></div>
    <div className="rounded-xl bg-white dark:bg-[#08231f] p-3"><div className="text-xs text-gray-500">{ar?"عناصر ستحذف":"Items deleted"}</div><div className="text-xl font-bold">{preview.item_ids.length}</div></div>
    <div className="rounded-xl bg-white dark:bg-[#08231f] p-3"><div className="text-xs text-gray-500">{ar?"عكس رسوم الطلبات":"Charge reversals"}</div><div className="text-sm font-bold tabular-nums">{money(preview.charge_reversal_minor)}</div></div>
    <div className="rounded-xl bg-white dark:bg-[#08231f] p-3"><div className="text-xs text-gray-500">{ar?"توزيعات ستفك":"Allocations released"}</div><div className="text-sm font-bold tabular-nums">{money(preview.allocation_amount_minor)}</div></div>
    <div className="rounded-xl bg-white dark:bg-[#08231f] p-3"><div className="text-xs text-gray-500">{ar?"مكافآت أهداف ستُضاف":"Goal bonuses awarded"}</div><div className="text-sm font-bold tabular-nums">{money(preview.goal_bonus_award_minor)}</div></div>
    <div className="rounded-xl bg-white dark:bg-[#08231f] p-3"><div className="text-xs text-gray-500">{ar?"صافي تعديل الرصيد":"Net balance adjustment"}</div><div className="text-sm font-bold tabular-nums">{money(preview.net_balance_adjustment_minor)}</div></div>
   </div>
   <div className="text-sm text-gray-700 dark:text-[#c6dfce] space-y-1">
    <p>{ar?"الدفعات الأصلية لن تُحذف، وستبقى القيود المالية الأصلية مع قيود عكس مرتبطة بها.":"Original payments are preserved; original ledger entries remain with linked reversals."}</p>
    <p>{ar?"توزيعات الدفعات المرتبطة بالطلبات المحذوفة ستُفك، وتبقى الدفعات نفسها ورصيد العميل المالي محفوظين. المبلغ المفكوك يصبح رصيدًا غير موزع للعميل.":"Allocations linked to removed orders are released; payment records and authoritative customer balances are preserved. Released amounts become unallocated customer credit."}</p>
    <p>{ar?"الأهداف المكتملة تبقى كسجل تاريخي؛ وإذا لم يعد التقدم يحقق شرطها تُعكس مكافأتها بقيد مالي مرتبط بدل حذف سجل الهدف.":"Completed goals remain as historical records; if their qualifying progress falls below target, the bonus is reversed with a linked ledger entry rather than deleting the goal."}</p>
    <p>{ar?"عدد توزيعات الدفعات المتأثرة: ":"Affected payment allocations: "}{preview.allocation_count}</p>
   </div>
   {preview.goal_effects?.length>0&&<div className="space-y-2"><h3 className="text-sm font-semibold">{ar?"تأثير الأهداف":"Goal impact"}</h3>{preview.goal_effects.map(g=><div key={g.goal_id} className="rounded-xl bg-white dark:bg-[#08231f] p-3 text-xs space-y-1"><div>{ar?"التقدم: ":"Progress: "}{g.customer_name}: {g.current_progress} ← {g.remaining_progress} {ar?"من ":"of "}{g.target_quantity} · {g.status}</div>{g.requires_bonus_reversal&&<div className="text-amber-700 dark:text-amber-300">{ar?"سيتم عكس المكافأة: ":"Bonus reversal: "}{money(g.remaining_bonus_reversal_minor)}</div>}{g.will_complete_active_goal&&<div className="text-emerald-700 dark:text-emerald-300">{ar?"سيكتمل الهدف بعد التنظيف وستُضاف مكافأة: ":"Goal will complete after cleanup; bonus awarded: "}{money(g.bonus_to_be_awarded_minor)}</div>}{g.will_fail_active_goal&&<div className="text-amber-700 dark:text-amber-300">{ar?"سينتهي الهدف دون بلوغ العدد المطلوب.":"Goal will expire below its target."}</div>}</div>)}</div>}
   {preview.blockers?.length>0&&<div className="rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-3 space-y-1 text-sm text-red-700 dark:text-red-300"><div className="font-bold flex items-center gap-2"><AlertTriangle className="w-4 h-4"/>{ar?"لا يمكن تنفيذ الحذف بهذه الحالة":"Cleanup is blocked"}</div>{preview.blockers.map((b,i)=><p key={i}>{b}</p>)}</div>}
   <label className="block text-sm font-semibold">{ar?"سبب الحذف (للتوثيق)":"Reason for cleanup (audit)"}</label>
   <textarea value={reason} onChange={e=>{setPendingOperationId(null);setReason(e.target.value);}} rows={2} maxLength={500} className="w-full rounded-xl border border-gray-300 dark:border-[#28574e] bg-white dark:bg-[#08231f] p-3 text-sm outline-none" placeholder={ar?"مثال: طلب أُضيف بالخطأ باسم عميل لم يطلبه":"Example: order was mistakenly entered for a customer who did not place it"}/>
   <Button type="button" variant="danger" onClick={()=>setShowBin(true)} disabled={!!preview.blockers?.length||reason.trim().length<3||executing}><Trash2 className="w-4 h-4"/>{ar?"تأكيد الحذف النهائي":"Confirm permanent deletion"}</Button>
  </section>}
  {showBin&&<div className="fixed inset-0 z-[100] bg-black/60 flex items-center justify-center p-4"><div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#08231f] border border-gray-200 dark:border-[#28574e] p-5 space-y-4" dir={ar?"rtl":"ltr"}>
   <div className="flex items-center gap-2"><LockKeyhole className="w-5 h-5 text-amber-500"/><h2 className="font-bold">{ar?"تحقق أمني قبل الحذف":"Security verification"}</h2></div>
   <p className="text-xs text-gray-500 dark:text-[#8eb698]">{ar?"أدخل رمز BIN في هذه النافذة فقط. لن يُرسل إلى سارة أو يُحفظ في سجل المحادثة.":"Enter your BIN only here. It is not sent to Sarah or stored in chat history."}</p>
   <input type="password" inputMode="numeric" autoComplete="off" maxLength={12} value={bin} onChange={e=>setBin(e.target.value.replace(/\D/g,""))} className="w-full rounded-xl border border-gray-300 dark:border-[#28574e] bg-transparent p-3 text-center text-xl tracking-[0.35em]" placeholder="••••"/>
   <div className="flex gap-2"><Button type="button" variant="outline" className="flex-1" onClick={()=>{setBin("");setShowBin(false);}} disabled={executing}>{ar?"إلغاء":"Cancel"}</Button><Button type="button" variant="danger" className="flex-1" onClick={execute} disabled={executing||bin.trim().length<4}>{executing?<Loader2 className="w-4 h-4 animate-spin"/>:<Trash2 className="w-4 h-4"/>}{ar?"تنفيذ الحذف":"Delete"}</Button></div>
  </div></div>}
  {error&&<div className="rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 p-3 text-sm text-red-700 dark:text-red-300 break-words">{error}</div>}
  {success&&<div className="rounded-xl border border-emerald-300 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/20 p-4 space-y-2 text-sm text-emerald-800 dark:text-emerald-200"><div className="font-bold flex items-center gap-2"><CheckCircle2 className="w-5 h-5"/>{ar?"اكتمل الحذف والتسوية":"Cleanup completed"}</div><p>{ar?"حُذف ":"Deleted "}{success.deleted_orders}{ar?" طلب و":" orders and "}{success.deleted_items}{ar?" عنصر.":" items."}</p><p>{ar?"قيمة عكس الرسوم: ":"Charge reversals: "}{money(success.reversed_charge_minor)}.</p><p>{ar?"صافي تعديل الرصيد: ":"Net balance adjustment: "}{money(success.net_balance_adjustment_minor)}.</p><p>{ar?"عكس مكافآت الأهداف: ":"Goal bonus reversals: "}{money(success.goal_bonus_reversal_minor)} · {ar?"مكافآت أُضيفت: ":"Bonuses awarded: "}{money(success.goal_bonus_award_minor)}.</p><p>{ar?"الدفعات الأصلية محفوظة.":"Original payments were preserved."}</p></div>}
 </div>;
};
