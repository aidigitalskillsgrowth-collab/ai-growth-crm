import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const getSupabase = () => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
  return createClient(url, key);
};

// १. वेळ आलेले सर्व Follow-up आणि Webinar Reminder मेसेजेस पाठवणे (GET / Cron)
export async function GET() {
  try {
    const supabase = getSupabase();
    const nowIso = new Date().toISOString();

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
      return NextResponse.json({ success: true, processed: 0, message: 'No due followups right now.' });
    }

    const results: any[] = [];

    for (const item of dueItems) {
      const phoneId = String(item.meta_phone_id || '').trim();
      let cleanPhone = String(item.customer_phone || '').replace(/\D/g, '');
      if (cleanPhone.length === 10) cleanPhone = `91${cleanPhone}`;

      if (!phoneId || !cleanPhone) {
        await supabase
          .from('scheduled_followups')
          .update({ status: 'failed' })
          .eq('id', item.id);
        results.push({ id: item.id, status: 'failed', reason: 'Missing phone or meta_phone_id' });
        continue;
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
        results.push({ id: item.id, status: 'skipped', reason: 'Missing WhatsApp Access Token' });
        continue;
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
            sender: item.campaign_type === 'webinar_reminder' ? 'Webinar Reminder' : '2-Day Follow-Up',
            customer_phone: cleanPhone,
            text: String(item.message_text || ''),
            meta_phone_id: phoneId,
            direction: 'outgoing',
            sender_type: 'ai',
          },
        ] as any);

        results.push({ id: item.id, phone: cleanPhone, status: 'sent' });
      } else {
        await supabase
          .from('scheduled_followups')
          .update({ status: 'failed' })
          .eq('id', item.id);
        results.push({
          id: item.id,
          phone: cleanPhone,
          status: 'failed',
          error: waData?.error?.message || 'Meta API error',
        });
      }
    }

    return NextResponse.json({ success: true, processed: results.length, results });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || 'Cron error' }, { status: 500 });
  }
}

// २. वेबिनारच्या ठराविक वेळेपूर्वी रिमाइंडर मेसेज शेड्यूल करणे (POST)
export async function POST(request: NextRequest) {
  try {
    const supabase = getSupabase();
    const body = await request.json();

    const metaPhoneId = String(body?.metaPhoneId || '').trim();
    const clientEmail = String(body?.clientEmail || '').trim().toLowerCase();
    const webinarTitle = String(body?.webinarTitle || 'Live Webinar').trim();
    const webinarTimeIso = String(body?.webinarTimeIso || '').trim();
    const minutesBefore = Number(body?.minutesBefore) || 30;
    const customMessage = String(body?.messageText || '').trim();
    const phonesInput: string[] = Array.isArray(body?.phones) ? body.phones : [];

    if (!metaPhoneId || !webinarTimeIso) {
      return NextResponse.json(
        { error: 'metaPhoneId आणि webinarTimeIso आवश्यक आहे.' },
        { status: 400 }
      );
    }

    const webinarMs = new Date(webinarTimeIso).getTime();
    if (isNaN(webinarMs)) {
      return NextResponse.json({ error: 'वेबिनारची तारीख/वेळ बरोबर नाही.' }, { status: 400 });
    }

    const remindAtIso = new Date(webinarMs - minutesBefore * 60 * 1000).toISOString();

    let targetPhones = phonesInput
      .map((p) => String(p || '').replace(/\D/g, ''))
      .filter(Boolean);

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
        { error: 'रिमाइंडर पाठवण्यासाठी कोणतेही लीड नंबर्स सापडले नाहीत.' },
        { status: 400 }
      );
    }

    const defaultMsg = `⏰ *Webinar Reminder: ${webinarTitle}*\n\nनमस्कार मित्र! 🙏 आपला लाईव्ह वेबिनार *${minutesBefore} मिनिटांत* सुरू होत आहे. कृपया वेळेवर जॉईन व्हा!`;

    const rowsToInsert = uniquePhones.map((ph) => ({
      client_email: clientEmail,
      meta_phone_id: metaPhoneId,
      customer_phone: ph.length === 10 ? `91${ph}` : ph,
      customer_name: 'मित्र',
      campaign_type: 'webinar_reminder',
      message_text: customMessage || defaultMsg,
      send_at: remindAtIso,
      status: 'pending',
    }));

    const { error: insErr } = await supabase.from('scheduled_followups').insert(rowsToInsert);
    if (insErr) {
      return NextResponse.json({ error: insErr.message }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      scheduledCount: rowsToInsert.length,
      remindAt: remindAtIso,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Schedule failed' }, { status: 500 });
  }
}