'use client';

import { useEffect } from 'react';
import { fetchTransactionsFromSupabase } from '@/lib/transactionsSync';

type Props = {
  active: boolean;
  supabase: any;
  metaPhoneId?: string;
  loggedInEmail?: string;
  onLoaded: (rows: any[]) => void;
  refreshKey?: number;
};

export default function FinanceDbSync({
  active,
  supabase,
  metaPhoneId,
  loggedInEmail,
  onLoaded,
  refreshKey = 0,
}: Props) {
  useEffect(() => {
    if (!active) return;
    const email = (loggedInEmail || '').trim().toLowerCase();
    const phoneId = (metaPhoneId || '').trim();
    if (!email && !phoneId) return;

    fetchTransactionsFromSupabase(supabase, phoneId, email).then((rows) => {
      if (Array.isArray(rows)) onLoaded(rows);
    });
  }, [active, supabase, metaPhoneId, loggedInEmail, onLoaded, refreshKey]);

  return null;
}
