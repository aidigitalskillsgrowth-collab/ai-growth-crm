'use client';

import { useEffect } from 'react';

type Props = {
  active: boolean;
  supabase: any;
  onLoaded: (rows: any[]) => void;
};

export default function FollowupsQueueSync({ active, supabase, onLoaded }: Props) {
  useEffect(() => {
    if (!active || !supabase) return;
    supabase
      .from('scheduled_followups')
      .select('*')
      .order('created_at', { ascending: false })
      .then(({ data, error }: any) => {
        if (!error && Array.isArray(data)) onLoaded(data);
      });
  }, [active, supabase, onLoaded]);

  return null;
}
