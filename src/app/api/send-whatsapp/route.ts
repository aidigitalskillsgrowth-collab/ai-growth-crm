import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const toPhone = String(body?.toPhone || '').replace(/\D/g, '');
    const messageText = String(body?.messageText || '').trim();
    const attachmentUrl = String(body?.attachmentUrl || '').trim();
    const attachmentType = String(body?.attachmentType || '').trim().toLowerCase(); // 'image' | 'document'
    const attachmentName = String(body?.attachmentName || 'document.pdf').trim();
    const metaPhoneId = String(body?.metaPhoneId || '').trim();
    const clientEmail = String(body?.clientEmail || '').trim().toLowerCase();

    if (!toPhone || (!messageText && !attachmentUrl)) {
      return NextResponse.json(
        { error: 'ग्राहकाचा नंबर आणि मेसेज किंवा अटॅचमेंट आवश्यक आहे.' },
        { status: 400 }
      );
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';

    if (!supabaseUrl || !supabaseKey) {
      return NextResponse.json({ error: 'Supabase configuration missing.' }, { status: 500 });
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    let client: any = null;
    if (metaPhoneId) {
      const { data } = await supabase
        .from('client_settings')
        .select('*')
        .eq('metaPhoneId', metaPhoneId)
        .maybeSingle();
      client = data;
    }
    if (!client && clientEmail) {
      const { data } = await supabase
        .from('client_settings')
        .select('*')
        .ilike('client_email', clientEmail)
        .maybeSingle();
      client = data;
    }

    const activePhoneId = String(
      client?.metaPhoneId || metaPhoneId || process.env.WHATSAPP_PHONE_NUMBER_ID || ''
    ).trim();
    const accessToken = String(
      client?.accessToken || process.env.WHATSAPP_ACCESS_TOKEN || ''
    ).trim();

    if (!activePhoneId || !accessToken) {
      return NextResponse.json(
        { error: 'Meta Phone Number ID किंवा Access Token सेट केलेले नाही.' },
        { status: 400 }
      );
    }

    const formattedTo = toPhone.length === 10 ? `91${toPhone}` : toPhone;
    const metaEndpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(activePhoneId)}/messages`;

    // १. जर Attachment (Image किंवा PDF) असेल तर आधी ती पाठवणे
    if (attachmentUrl) {
      const mediaPayload: any =
        attachmentType === 'image'
          ? {
              messaging_product: 'whatsapp',
              to: formattedTo,
              type: 'image',
              image: {
                link: attachmentUrl,
                ...(messageText ? { caption: messageText } : {}),
              },
            }
          : {
              messaging_product: 'whatsapp',
              to: formattedTo,
              type: 'document',
              document: {
                link: attachmentUrl,
                filename: attachmentName || 'file.pdf',
                ...(messageText ? { caption: messageText } : {}),
              },
            };

      const mediaRes = await fetch(metaEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(mediaPayload),
      });

      const mediaData = await mediaRes.json().catch(() => ({}));
      if (!mediaRes.ok) {
        return NextResponse.json(
          { error: mediaData?.error?.message || 'WhatsApp वर फाईल पाठवताना त्रुटी आली.' },
          { status: 400 }
        );
      }

      const displayText = messageText
        ? `${messageText}\n📎 Attachment: ${attachmentUrl}`
        : `📎 Attachment (${attachmentName}): ${attachmentUrl}`;

      const { error: insMediaErr } = await supabase.from('messages').insert([
        {
          sender: 'You (Manual Reply)',
          customer_phone: formattedTo,
          text: displayText,
          meta_phone_id: activePhoneId,
          direction: 'outgoing',
          sender_type: 'human',
        },
      ] as any);

      if (insMediaErr) {
        await supabase.from('messages').insert([
          {
            sender: `You ➔ ${formattedTo}`,
            text: displayText,
            meta_phone_id: activePhoneId,
          },
        ] as any);
      }

      return NextResponse.json({ success: true, mediaData }, { status: 200 });
    }

    // २. साधा Text मेसेज पाठवणे
    const metaRes = await fetch(metaEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: formattedTo,
        type: 'text',
        text: { body: messageText },
      }),
    });

    const metaData = await metaRes.json().catch(() => ({}));
    if (!metaRes.ok) {
      return NextResponse.json(
        { error: metaData?.error?.message || 'WhatsApp वर मेसेज पाठवताना त्रुटी आली.' },
        { status: 400 }
      );
    }

    const { error: insErr } = await supabase.from('messages').insert([
      {
        sender: 'You (Manual Reply)',
        customer_phone: formattedTo,
        text: messageText,
        meta_phone_id: activePhoneId,
        direction: 'outgoing',
        sender_type: 'human',
      },
    ] as any);

    if (insErr) {
      await supabase.from('messages').insert([
        {
          sender: `You ➔ ${formattedTo}`,
          text: messageText,
          meta_phone_id: activePhoneId,
        },
      ] as any);
    }

    return NextResponse.json({ success: true, metaData }, { status: 200 });
  } catch (err: any) {
    console.error('Send WhatsApp Manual Error:', err);
    return NextResponse.json(
      { error: err?.message || 'Internal Server Error' },
      { status: 500 }
    );
  }
}