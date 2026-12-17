import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const getSupabase = () => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
  return createClient(url, key);
};

function isAuthorizedCronRequest(request: NextRequest): boolean {
  const configuredSecret = String(process.env.CRON_SECRET || '').trim();
  if (!configuredSecret) return true;

  const authHeader = String(request.headers.get('authorization') || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const querySecret = String(request.nextUrl.searchParams.get('secret') || '').trim();

  return bearerToken === configuredSecret || querySecret === configuredSecret;
}

async function dispatchSingleScheduledItem(supabase: any, item: any) {
  const phoneId = String(item.meta_phone_id || '').trim();
  let cleanPhone = String(item.customer_phone || '').replace(/\D/g, '');
  if (cleanPhone.length === 10) cleanPhone = `91${cleanPhone}`;

  if (!phoneId || !cleanPhone) {
    await supabase.from('scheduled_followups').update({ status: 'failed' }).eq('id', item.id);
    return { ok: false, error: 'Missing phone or meta_phone_id' };
  }

  const { data: client } = await supabase
    .from('client_settings')
    .select('accessToken')
    .eq('metaPhoneId', phoneId)
    .maybeSingle();

  const accessToken = String(
    client?.accessToken || process.env.WHATSAPP_ACCESS_TOKEN || ''
  ).trim();

  if (!accessToken) {
    return { ok: false, error: 'Missing WhatsApp Access Token' };
  }

  const waRes = await fetch(
    `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneId)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: cleanPhone,
        type: 'text',
        text: { body: String(item.message_text || '') },
      }),
    }
  );

  const waData = await waRes.json().catch(() => ({}));

  if (waRes.ok) {
    await supabase
      .from('scheduled_followups')
      .update({ status: 'sent', sent_at: new Date().toISOString() })
      .eq('id', item.id);

    await supabase.from('messages').insert([
      {
        sender: item.campaign_type === 'webinar_reminder' ? 'Webinar Reminder' : 'Scheduled Follow-Up',
        customer_phone: cleanPhone,
        text: String(item.message_text || ''),
        meta_phone_id: phoneId,
        direction: 'outgoing',
        sender_type: 'ai',
      },
    ] as any);

    return { ok: true, sentTo: cleanPhone };
  }

  await supabase.from('scheduled_followups').update({ status: 'failed' }).eq('id', item.id);
  return { ok: false, error: waData?.error?.message || 'Meta API error' };
}

// १. वेळ आलेले मेसेजेस सुरक्षित Cron द्वारे पाठवणे (GET)
export async function GET(request: NextRequest) {
  try {
    if (!isAuthorizedCronRequest(request)) {
      return NextResponse.json({ success: false, error: 'Unauthorized cron token.' }, { status: 401 });
    }

    const supabase = getSupabase();
    const nowIso = new Date().toISOString();
    const gapMinutes = Math.max(0, Number(request.nextUrl.searchParams.get('gapMinutes') || 0));

    const { data: dueItems, error } = await supabase
      .from('scheduled_followups')
      .select('*')
      .eq('status', 'pending')
      .lte('send_at', nowIso)
      .order('send_at', { ascending: true })
      .limit(50);

    if (error) {
      return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }

    if (!dueItems || dueItems.length === 0) {
      return NextResponse.json({ success: true, processed: 0, message: 'No due messages right now.' });
    }

    if (gapMinutes > 0) {
      const { data: lastSent } = await supabase
        .from('scheduled_followups')
        .select('sent_at')
        .eq('status', 'sent')
        .not('sent_at', 'is', null)
        .order('sent_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (lastSent?.sent_at) {
        const elapsedMs = Date.now() - new Date(lastSent.sent_at).getTime();
        const requiredGapMs = gapMinutes * 60 * 1000;
        if (elapsedMs < requiredGapMs) {
          const waitSec = Math.ceil((requiredGapMs - elapsedMs) / 1000);
          return NextResponse.json({
            success: true,
            processed: 0,
            waitingGapSeconds: waitSec,
            message: `Waiting ${gapMinutes} min gap between messages (${waitSec}s left).`,
          });
        }
      }
    }

    const item = dueItems[0];
    const result = await dispatchSingleScheduledItem(supabase, item);

    if (!result.ok) {
      return NextResponse.json({ success: false, error: result.error }, { status: 400 });
    }

    return NextResponse.json({ success: true, processed: 1, sentTo: result.sentTo, id: item.id });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || 'Cron error' }, { status: 500 });
  }
}

// २. मॅन्युअल Follow-up किंवा Webinar Reminder शेड्यूल करणे (POST)
export async function POST(request: NextRequest) {
  try {
    const supabase = getSupabase();
    const body = await request.json();

    const mode = String(body?.mode || 'followup').trim();
    const metaPhoneId = String(body?.metaPhoneId || '').trim();
    const clientEmail = String(body?.clientEmail || '').trim().toLowerCase();
    const messageText = String(body?.messageText || '').trim();
    const singlePhone = String(body?.phone || '').replace(/\D/g, '');
    const phonesInput: string[] = Array.isArray(body?.phones) ? body.phones : [];

    if (!metaPhoneId || !messageText) {
      return NextResponse.json(
        { error: 'Meta Phone Number ID आणि मेसेज मजकूर आवश्यक आहे.' },
        { status: 400 }
      );
    }

    let sendAtMs = Date.now();

    if (mode === 'webinar') {
      const webinarTimeIso = String(body?.webinarTimeIso || '').trim();
      const minutesBefore = Math.max(0, Number(body?.minutesBefore) || 0);
      const webinarMs = new Date(webinarTimeIso).getTime();
      if (!webinarTimeIso || isNaN(webinarMs)) {
        return NextResponse.json({ error: 'कृपया वैध वेबिनार तारीख आणि वेळ निवडा.' }, { status: 400 });
      }
      sendAtMs = webinarMs - minutesBefore * 60 * 1000;
    } else {
      const delayDays = Math.max(0, Number(body?.delayDays) || 0);
      const delayHours = Math.max(0, Number(body?.delayHours) || 0);
      sendAtMs = Date.now() + (delayDays * 24 + delayHours) * 60 * 60 * 1000;
    }

    const sendAtIso = new Date(sendAtMs).toISOString();

    let targetPhones = singlePhone
      ? [singlePhone]
      : phonesInput.map((p) => String(p || '').replace(/\D/g, '')).filter(Boolean);

    if (targetPhones.length === 0) {
      const { data: leadsRows } = await supabase
        .from('leads')
        .select('phone')
        .eq('meta_phone_id', metaPhoneId);
      targetPhones = (leadsRows || [])
        .map((r: any) => String(r?.phone || '').replace(/\D/g, ''))
        .filter(Boolean);
    }

    const uniquePhones = Array.from(new Set(targetPhones));
    if (uniquePhones.length === 0) {
      return NextResponse.json(
        { error: 'मेसेज पाठवण्यासाठी नंबर टाका किंवा Leads मध्ये नंबर असल्याची खात्री करा.' },
        { status: 400 }
      );
    }

    const rowsToInsert = uniquePhones.map((ph) => ({
      client_email: clientEmail,
      meta_phone_id: metaPhoneId,
      customer_phone: ph.length === 10 ? `91${ph}` : ph,
      customer_name: 'मित्र',
      campaign_type: mode === 'webinar' ? 'webinar_reminder' : 'manual_followup',
      message_text: messageText,
      send_at: sendAtIso,
      status: 'pending',
    }));

    const { error: insErr } = await supabase.from('scheduled_followups').insert(rowsToInsert);
    if (insErr) {
      return NextResponse.json({ error: insErr.message }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      scheduledCount: rowsToInsert.length,
      sendAt: sendAtIso,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Schedule failed' }, { status: 500 });
  }
}

// ३. एखादा शेड्यूल केलेला मेसेज तात्काळ (Send Now) पाठवणे (PATCH)
export async function PATCH(request: NextRequest) {
  try {
    const supabase = getSupabase();
    const body = await request.json();
    const id = String(body?.id || '').trim();

    if (!id) {
      return NextResponse.json({ error: 'Scheduled item ID required.' }, { status: 400 });
    }

    const { data: item, error } = await supabase
      .from('scheduled_followups')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error || !item) {
      return NextResponse.json({ error: 'शेड्यूल केलेला मेसेज सापडला नाही.' }, { status: 404 });
    }

    const result = await dispatchSingleScheduledItem(supabase, item);
    if (!result.ok) {
      return NextResponse.json({ success: false, error: result.error }, { status: 400 });
    }

    return NextResponse.json({ success: true, sentTo: result.sentTo });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || 'Send Now failed' }, { status: 500 });
  }
}