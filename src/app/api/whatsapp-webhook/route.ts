import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

async function resolveIncomingMediaUrl(
  message: any,
  accessToken: string,
  supabase: any
): Promise<string | null> {
  try {
    if (!accessToken || !supabase) return null;

    const msgType = String(message?.type || '').toLowerCase();
    const mediaObj =
      msgType === 'image'
        ? message?.image
        : msgType === 'document'
        ? message?.document
        : null;

    const mediaId = String(mediaObj?.id || '').trim();
    if (!mediaId) return null;

    const metaInfoRes = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );
    const metaInfo = await metaInfoRes.json().catch(() => ({}));
    const downloadUrl = String(metaInfo?.url || '').trim();
    const mimeType = String(metaInfo?.mime_type || mediaObj?.mime_type || 'application/octet-stream');

    if (!metaInfoRes.ok || !downloadUrl) return null;

    const binRes = await fetch(downloadUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    if (!binRes.ok) return null;

    const arrayBuffer = await binRes.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    let ext = 'bin';
    if (mimeType.includes('jpeg') || mimeType.includes('jpg')) ext = 'jpg';
    else if (mimeType.includes('png')) ext = 'png';
    else if (mimeType.includes('webp')) ext = 'webp';
    else if (mimeType.includes('pdf')) ext = 'pdf';

    const fileName = `incoming/${Date.now()}_${mediaId}.${ext}`;
    const { error: upErr } = await supabase.storage
      .from('whatsapp-attachments')
      .upload(fileName, buffer, {
        contentType: mimeType,
        upsert: false,
      });

    if (upErr) {
      console.error('Incoming media upload error:', upErr.message);
      return null;
    }

    const { data: pubData } = supabase.storage
      .from('whatsapp-attachments')
      .getPublicUrl(fileName);

    return String(pubData?.publicUrl || '').trim() || null;
  } catch (err) {
    console.error('resolveIncomingMediaUrl error:', err);
    return null;
  }
}

async function sendWhatsAppReply(
  phoneNumberId: string,
  accessToken: string,
  toPhone: string,
  replyText: string,
  supabase?: any
): Promise<boolean> {
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: toPhone,
      type: 'text',
      text: { body: replyText },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Meta Send Message Error:', JSON.stringify(data));
    return false;
  }
  console.log('Meta Send Message Success:', JSON.stringify(data));

  if (supabase) {
    const { error: outErr } = await supabase.from('messages').insert([
      {
        sender: 'AI Auto-Reply',
        customer_phone: toPhone,
        text: replyText,
        meta_phone_id: phoneNumberId,
        direction: 'outgoing',
        sender_type: 'ai',
      },
    ] as any);

    if (outErr) {
      await supabase.from('messages').insert([
        {
          sender: `AI Auto-Reply ➔ ${toPhone}`,
          text: replyText,
          meta_phone_id: phoneIdSafe(phoneNumberId),
        },
      ] as any);
    }
  }

  return true;
}

function phoneIdSafe(id: string) {
  return String(id || '').trim();
}

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  const VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN || 'ravi_crm_verified_2026';

  if (mode && token) {
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      return new NextResponse(challenge, { status: 200 });
    }
    return new NextResponse('Forbidden', { status: 403 });
  }
  return new NextResponse('Bad Request', { status: 400 });
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const entry = body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;
    const messages = value?.messages;
    const contactName = String(value?.contacts?.[0]?.profile?.name || '').trim();
    const phoneNumberId = String(value?.metadata?.phone_number_id || '').trim();

    if (messages && messages.length > 0) {
      const message = messages[0];
      const senderPhone = String(message.from || '').trim();
      const rawText = String(message.text?.body || '').trim();
      const captionText = String(
        message.image?.caption || message.document?.caption || ''
      ).trim();

      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
      const supabaseKey =
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';

      if (supabaseUrl && supabaseKey) {
        const supabase = createClient(supabaseUrl, supabaseKey);

        let client: any = null;
        if (phoneNumberId) {
          const { data } = await supabase
            .from('client_settings')
            .select('*')
            .eq('metaPhoneId', phoneNumberId)
            .maybeSingle();
          client = data;
        }

        const accessToken = String(
          client?.accessToken || process.env.WHATSAPP_ACCESS_TOKEN || ''
        ).trim();

        let messageText = rawText;
        if (!messageText) {
          const mediaPublicUrl = await resolveIncomingMediaUrl(message, accessToken, supabase);
          const docLabel = message?.document?.filename ? ` (${message.document.filename})` : '';
          if (mediaPublicUrl) {
            messageText = captionText
              ? `${captionText}\n📎 Media${docLabel}: ${mediaPublicUrl}`
              : `📎 Media${docLabel}: ${mediaPublicUrl}`;
          } else {
            messageText = captionText || 'Media/Non-text Message';
          }
        }

        const { error } = await supabase.from('messages').insert([
          {
            sender: senderPhone,
            customer_phone: senderPhone,
            text: messageText,
            meta_phone_id: phoneNumberId || null,
            direction: 'incoming',
            sender_type: 'customer',
          },
        ] as any);

        if (error) {
          await supabase.from('messages').insert([
            {
              sender: senderPhone,
              text: messageText,
              meta_phone_id: phoneNumberId || null,
            },
          ] as any);
        }

        if (phoneNumberId && message.text?.body) {
          const isPlanExpired =
            client?.billing_cycle === 'expired' ||
            (client?.plan_expires_at && new Date(client.plan_expires_at).getTime() < Date.now());

          if (isPlanExpired) {
            console.log('Skipping Auto-Reply: Client subscription expired for', phoneNumberId);
            return NextResponse.json({ success: true, expired: true }, { status: 200 });
          }

          const allowedList = Array.isArray(client?.allowed_modules)
            ? client.allowed_modules
            : ['inbox', 'agents'];
          const hasModuleAccess =
            allowedList.includes('inbox') ||
            allowedList.includes('agents') ||
            allowedList.includes('workflow');

          let apiKey = String(client?.geminiApiKey || process.env.GEMINI_API_KEY || '').trim();
          if (!apiKey) {
            const { data: adminRow } = await supabase
              .from('client_settings')
              .select('geminiApiKey')
              .ilike('client_email', 'aidigitalskillsgrowth@gmail.com')
              .maybeSingle();
            apiKey = String(adminRow?.geminiApiKey || '').trim();
          }

          const systemPrompt = String(client?.systemPrompt || '').trim();
          const autoReplyEnabled = client?.aiAutoReply !== false;

          const lowerMsg = messageText.toLowerCase();
          const { data: activeWorkflows } = await supabase
            .from('workflows')
            .select('*')
            .eq('meta_phone_id', phoneNumberId)
            .eq('is_active', true);

          let matchedWorkflow: any = null;
          if (Array.isArray(activeWorkflows)) {
            for (const wf of activeWorkflows) {
              const keywords = String(wf.trigger_keywords || '')
                .split(',')
                .map((k) => k.trim().toLowerCase())
                .filter(Boolean);

              if (keywords.includes('*') || keywords.some((kw) => lowerMsg.includes(kw))) {
                matchedWorkflow = wf;
                break;
              }
            }
          }

          if (matchedWorkflow) {
            const cleanPhone = senderPhone.replace(/^91/, '');
            const { data: existingLead } = await supabase
              .from('leads')
              .select('id')
              .eq('meta_phone_id', phoneNumberId)
              .eq('phone', cleanPhone)
              .maybeSingle();

            if (existingLead?.id) {
              await supabase
                .from('leads')
                .update({
                  notes: `Latest WhatsApp (${matchedWorkflow.name}): ${messageText}`,
                  status: 'Contacted',
                })
                .eq('id', existingLead.id);
            } else {
              await supabase.from('leads').insert([
                {
                  client_email: client?.client_email || '',
                  meta_phone_id: phoneNumberId,
                  name: contactName || `WhatsApp User (${cleanPhone.slice(-4)})`,
                  phone: cleanPhone,
                  service: matchedWorkflow.lead_service || 'WhatsApp Inquiry',
                  deal_value: Number(matchedWorkflow.lead_value) || 2000,
                  status: 'New Lead',
                  source: `Workflow: ${matchedWorkflow.name}`,
                  sentiment: 'Highly Interested',
                  notes: `Auto-captured via WhatsApp: "${messageText}"`,
                  pipeline_id: 'default_main',
                },
              ]);
            }
          }

          if (autoReplyEnabled && hasModuleAccess && accessToken) {
            let finalReply = '';

            if (
              matchedWorkflow &&
              matchedWorkflow.action_type === 'custom_reply' &&
              matchedWorkflow.reply_template
            ) {
              finalReply = String(matchedWorkflow.reply_template)
                .replace(/\{Name\}/gi, contactName || 'मित्र')
                .replace(/\{Service\}/gi, matchedWorkflow.lead_service || 'आमची सेवा')
                .replace(/\{Amount\}/gi, String(matchedWorkflow.lead_value || ''));
            } else if (apiKey) {
              try {
                const origin = request.nextUrl.origin;
                const workflowHint = matchedWorkflow
                  ? `\n\n[Active Workflow Triggered: ${matchedWorkflow.name} | Service: ${matchedWorkflow.lead_service} | Price: ₹${matchedWorkflow.lead_value}. Answer accordingly and encourage booking.]`
                  : '';

                const chatRes = await fetch(`${origin}/api/gemini-chat`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    apiKey,
                    message: messageText,
                    systemPrompt: `${systemPrompt}${workflowHint}`,
                  }),
                });
                const chatData = await chatRes.json().catch(() => ({}));
                if (chatRes.ok && chatData?.reply) {
                  finalReply = String(chatData.reply).trim();
                }
              } catch (chatErr: any) {
                console.error('Internal /api/gemini-chat fetch failed:', chatErr?.message || chatErr);
              }
            }

            if (!finalReply) {
              finalReply = `नमस्कार! 🙏 ${
                client?.businessName || 'AI Growth CRM'
              } कडून आपला मेसेज प्राप्त झाला आहे. आम्ही लवकरच आपल्याशी संपर्क साधतो.`;
            }

            await sendWhatsAppReply(phoneNumberId, accessToken, senderPhone, finalReply, supabase);

            try {
              const cleanTargetPhone = senderPhone.replace(/\D/g, '');
              const twoDaysLaterIso = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();

              const { data: existingPending } = await supabase
                .from('scheduled_followups')
                .select('id')
                .eq('meta_phone_id', phoneNumberId)
                .eq('customer_phone', cleanTargetPhone)
                .eq('campaign_type', 'followup_2_days')
                .eq('status', 'pending')
                .maybeSingle();

              if (!existingPending?.id) {
                await supabase.from('scheduled_followups').insert([
                  {
                    client_email: client?.client_email || '',
                    meta_phone_id: phoneNumberId,
                    customer_phone: cleanTargetPhone,
                    customer_name: contactName || 'मित्र',
                    campaign_type: 'followup_2_days',
                    message_text: `नमस्कार ${
                      contactName || 'मित्र'
                    } जी! 🙏 दोन दिवसांपूर्वी आपण *${
                      client?.businessName || 'AI Digital Skills Growth'
                    }* शी संपर्क साधला होता. आपल्याला काही प्रश्न असतील किंवा पुढील माहिती/ऑफर हवी असेल तर नक्की रिप्लाय करा.`,
                    send_at: twoDaysLaterIso,
                    status: 'pending',
                  },
                ]);
              }
            } catch (schedErr) {
              console.error('Scheduled followup insert skipped:', schedErr);
            }
          }
        }
      }
    }

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (err: any) {
    console.error('Webhook POST Catch Error:', err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}