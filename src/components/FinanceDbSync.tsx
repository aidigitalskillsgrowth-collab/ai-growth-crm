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
  onSyncComplete?: () => void;
};

export default function FinanceDbSync({
  active,
  supabase,
  metaPhoneId,
  loggedInEmail,
  onLoaded,
  refreshKey = 0,
  onSyncComplete,
}: Props) {
  useEffect(() => {
    if (!active) return;
    const email = (loggedInEmail || '').trim().toLowerCase();
    const phoneId = (metaPhoneId || '').trim();
    if (!email && !phoneId) {
      onSyncComplete?.();
      return;
    }

    let cancelled = false;
    fetchTransactionsFromSupabase(supabase, phoneId, email)
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) {
          onLoaded(rows);
        }
      })
      .finally(() => {
        if (!cancelled) onSyncComplete?.();
      });

    return () => {
      cancelled = true;
    };
  }, [active, supabase, metaPhoneId, loggedInEmail, onLoaded, refreshKey]);

  return null;
}
