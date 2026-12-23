'use client';

import { useEffect } from 'react';
import { fetchTransactionsFromSupabase } from '@/lib/transactionsSync';

type Props = {
  active: boolean;
  supabase: any;
  metaPhoneId?: string;
  loggedInEmail?: string;
  onLoaded: (rows: any[]) => void;
};

export default function FinanceDbSync({
  active,
  supabase,
  metaPhoneId,
  loggedInEmail,
  onLoaded,
}: Props) {
  useEffect(() => {
    if (!active) return;
    const email = (loggedInEmail || '').trim().toLowerCase();
    const phoneId = (metaPhoneId || '').trim();
    if (!email && !phoneId) return;

    fetchTransactionsFromSupabase(supabase, phoneId, email).then((rows) => {
      if (Array.isArray(rows)) onLoaded(rows);
    });
  }, [active, supabase, metaPhoneId, loggedInEmail, onLoaded]);

  return null;
}
