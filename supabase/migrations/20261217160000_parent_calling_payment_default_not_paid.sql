-- Payment is "not done" by default: new leads start as not_paid, and existing leads with
-- no payment value become not_paid (except converted ones, which are paid). The payment
-- reminder dialer calls hot leads whose payment_status is not_paid (or null).
alter table public.parent_calling_leads
  alter column payment_status set default 'not_paid';

update public.parent_calling_leads
   set payment_status = 'paid'
 where payment_status is null
   and follow_up_status = 'converted';

update public.parent_calling_leads
   set payment_status = 'not_paid'
 where payment_status is null;
