import type { SupabaseClient } from '@supabase/supabase-js';

export interface PersistedTransaction {
  id: string;
  customerName: string;
  phone: string;
  amount: number;
  gateway: string;
  status: 'Success' | 'Pending' | 'Failed';
  date: string;
}

export async function fetchTransactionsFromSupabase(
  supabase: SupabaseClient,
  metaPhoneId: string,
  clientEmail: string
): Promise<PersistedTransaction[] | null> {
  const phoneId = String(metaPhoneId || '').trim();
  const email = String(clientEmail || '').trim().toLowerCase();
  if (!phoneId && !email) return null;

  let query = supabase
    .from('transactions')
    .select('*')
    .order('created_at', { ascending: false });

  if (phoneId && email) {
    query = query.or(`meta_phone_id.eq.${phoneId},client_email.ilike.${email}`);
  } else if (phoneId) {
    query = query.eq('meta_phone_id', phoneId);
  } else {
    query = query.ilike('client_email', email);
  }

  const { data, error } = await query;
  if (error || !data) return null;

  return data.map((row: any) => ({
    id: String(row.id),
    customerName: row.customer_name || 'Customer',
    phone: row.phone || '',
    amount: Number(row.amount) || 0,
    gateway: row.gateway || 'Razorpay Live',
    status: (row.status || 'Success') as 'Success' | 'Pending' | 'Failed',
    date: row.created_at ? new Date(row.created_at).toLocaleString() : 'Live',
  }));
}

export async function saveTransactionToSupabase(
  supabase: SupabaseClient,
  payload: {
    id: string;
    clientEmail: string;
    metaPhoneId: string;
    customerName: string;
    phone: string;
    amount: number;
    gateway: string;
    status: 'Success' | 'Pending' | 'Failed';
  }
): Promise<boolean> {
  const { error } = await supabase.from('transactions').insert([
    {
      id: payload.id,
      client_email: String(payload.clientEmail || '').trim().toLowerCase() || null,
      meta_phone_id: String(payload.metaPhoneId || '').trim() || null,
      customer_name: payload.customerName,
      phone: payload.phone,
      amount: Number(payload.amount) || 0,
      gateway: payload.gateway,
      status: payload.status,
    },
  ]);

  return !error;
}