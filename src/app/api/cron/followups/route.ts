import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const getSupabase = () => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
  return createClient(url, key);
};

// १. वेळ आलेले मेसेजेस ठराविक गॅपने (gapMinutes) पाठवणे (GET / Cron)
export async function GET(request: NextRequest) {
  try {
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

    // जर gapMinutes > 0 असेल, तर शेवटचा मेसेज कधी गेला ते तपासून पुढचा मेसेज तितक्या मिनिटांनी पाठवणे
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
    const phoneId = String(item.meta_phone_id || '').trim();
    let cleanPhone = String(item.customer_phone || '').replace(/\D/g, '');
    if (cleanPhone.length === 10) cleanPhone = `91${cleanPhone}`;

    if (!phoneId || !cleanPhone) {
      await supabase.from('scheduled_followups').update({ status: 'failed' }).eq('id', item.id);
      return NextResponse.json({ success: false, error: 'Missing phone or meta_phone_id' }, { status: 400 });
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
      return NextResponse.json({ success: false, error: 'Missing WhatsApp Access Token' }, { status: 400 });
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

      return NextResponse.json({ success: true, processed: 1, sentTo: cleanPhone, id: item.id });
    }

    await supabase.from('scheduled_followups').update({ status: 'failed' }).eq('id', item.id);
    return NextResponse.json(
      { success: false, error: waData?.error?.message || 'Meta API error' },
      { status: 400 }
    );
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || 'Cron error' }, { status: 500 });
  }
}

// २. मॅन्युअल Follow-up (दिवस/तास) किंवा Webinar Reminder (वेळ व मिनिटे आधी) शेड्यूल करणे (POST)
export async function POST(request: NextRequest) {
  try {
    const supabase = getSupabase();
    const body = await request.json();

    const mode = String(body?.mode || 'followup').trim(); // 'followup' | 'webinar'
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