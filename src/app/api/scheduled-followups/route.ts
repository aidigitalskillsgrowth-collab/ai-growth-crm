import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

function getAdminSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  return createClient(url, key);
}

export async function GET() {
  const supabase = getAdminSupabase();
  if (!supabase) {
    return NextResponse.json({ rows: [], error: 'Missing Supabase env' }, { status: 500 });
  }
  const { data, error } = await supabase
    .from('scheduled_followups')
    .select('*')
    .order('send_at', { ascending: false })
    .limit(100);
  if (error) {
    return NextResponse.json({ rows: [], error: error.message }, { status: 500 });
  }
  return NextResponse.json({ rows: data ?? [] });
}

export async function POST(req: NextRequest) {
  const supabase = getAdminSupabase();
  if (!supabase) {
    return NextResponse.json({ success: false, error: 'Missing Supabase env' }, { status: 500 });
  }

  const body = await req.json();
  const manualPhone = String(body?.phone || '').replace(/\D/g, '');
  const messageText = String(body?.message_text || '').trim();
  const campaignType = String(body?.campaign_type || 'manual_followup');
  const sendAt = String(body?.send_at || new Date().toISOString());
  const metaPhoneId = body?.meta_phone_id ? String(body.meta_phone_id) : null;
  const clientEmail = body?.client_email ? String(body.client_email) : null;

  if (!messageText) {
    return NextResponse.json({ success: false, error: 'Message text required' }, { status: 400 });
  }

  let targets: { phone: string; name: string | null }[] = [];

  if (manualPhone) {
    targets = [{ phone: manualPhone, name: null }];
  } else {
    let query = supabase.from('leads').select('*').limit(500);
    if (metaPhoneId) {
      query = query.eq('meta_phone_id', metaPhoneId);
    }
    const { data: leads, error: leadsErr } = await query;
    if (leadsErr) {
      return NextResponse.json({ success: false, error: leadsErr.message }, { status: 500 });
    }
    targets = (leads || [])
      .map((l: any) => ({
        phone: String(l?.phone || l?.customer_phone || l?.mobile || l?.whatsapp || '').replace(/\D/g, ''),
        name: l?.name || l?.customer_name || null,
      }))
      .filter((t) => t.phone.length >= 10);
  }

  if (targets.length === 0 && !manualPhone) {
    const { data: allLeads } = await supabase.from("leads").select("*").limit(1000);
    targets = (allLeads || [])
      .map((l) => ({
        phone: String(l?.phone || l?.customer_phone || l?.mobile || l?.whatsapp || l?.contact || "").replace(/\D/g, ""),
        name: l?.name || l?.customer_name || null,
      }))
      .filter((t) => t.phone.length >= 10);
  }

  if (targets.length === 0 && !manualPhone) {
    const { data: prevRows } = await supabase.from("scheduled_followups").select("customer_phone,customer_name").limit(500);
    const seen = new Set();
    targets = (prevRows || [])
      .map((r) => ({
        phone: String(r?.customer_phone || "").replace(/\D/g, ""),
        name: r?.customer_name || null,
      }))
      .filter((t) => {
        if (t.phone.length < 10 || seen.has(t.phone)) return false;
        seen.add(t.phone);
        return true;
      });
  }

  if (targets.length === 0) {
    return NextResponse.json(
      { success: false, error: 'नंबर रिकामा आहे आणि Leads मध्ये कोणताही वैध नंबर सापडला नाही.' },
      { status: 400 }
    );
  }

  const rowsToInsert = targets.map((t) => ({
    customer_phone: t.phone,
    customer_name: t.name,
    message_text: messageText,
    campaign_type: campaignType,
    send_at: sendAt,
    status: 'pending',
    meta_phone_id: metaPhoneId,
    client_email: clientEmail,
  }));

  const { data: inserted, error: insertErr } = await supabase
    .from('scheduled_followups')
    .insert(rowsToInsert)
    .select();

  if (insertErr) {
    return NextResponse.json({ success: false, error: insertErr.message }, { status: 500 });
  }

  return NextResponse.json({
    success: true,
    scheduledCount: inserted?.length ?? rowsToInsert.length,
    sendAt,
    rows: inserted ?? [],
  });
}


export async function DELETE(req: NextRequest) {
  try {
    const { createClient } = await import("@supabase/supabase-js");
    const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL || "", process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "");
    const id = req.nextUrl.searchParams.get("id");
    if (!id) {
      return NextResponse.json({ success: false, error: "id required" }, { status: 400 });
    }
    const { error } = await supabase.from("scheduled_followups").delete().eq("id", id);
    if (error) {
      return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }
    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || "Delete failed" }, { status: 500 });
  }
}
