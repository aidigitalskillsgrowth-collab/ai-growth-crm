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

async function analyzeLeadIntentAndStage(
  messageText: string,
  hasImageMedia: boolean,
  apiKey: string,
  origin: string
): Promise<{ status: string; sentiment: string; score: number }> {
  const lower = String(messageText || '').toLowerCase();

  // १. वेगवान नियम-आधारित तपासणी (Instant Intent Rules)
  if (
    hasImageMedia ||
    lower.includes('paid') ||
    lower.includes('screenshot') ||
    lower.includes('payment kel') ||
    lower.includes('पेमेंट केले') ||
    lower.includes('पाठवले आहे') ||
    lower.includes('transaction')
  ) {
    return { status: 'Won', sentiment: 'Converted • Score 98/100', score: 98 };
  }

  if (
    lower.includes('not interested') ||
    lower.includes('cancel') ||
    lower.includes('stop') ||
    lower.includes('नको')
  ) {
    return { status: 'Lost', sentiment: 'Not Interested • Score 15/100', score: 15 };
  }

  if (
    lower.includes('join') ||
    lower.includes('payment link') ||
    lower.includes('upi') ||
    lower.includes('enroll') ||
    lower.includes('admission') ||
    lower.includes('घ्यायचा आहे') ||
    lower.includes('जॉईन')
  ) {
    return { status: 'Payment Sent', sentiment: 'Ready to Buy • Score 92/100', score: 92 };
  }

  // २. Gemini AI द्वारे सूक्ष्म इंटेंट व स्कोरिंग तपासणी
  if (apiKey) {
    try {
      const classifierPrompt = `Analyze this customer WhatsApp message and return ONLY a single JSON object with keys "status" (one of "New Lead", "Contacted", "Payment Sent", "Won", "Lost") and "score" (number 1-100). No markdown, no extra text. Message: "${messageText}"`;
      const res = await fetch(`${origin}/api/gemini-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          apiKey,
          message: classifierPrompt,
          systemPrompt: 'You are a strict JSON classifier for CRM lead stages.',
        }),
      });
      const data = await res.json().catch(() => ({}));
      const rawReply = String(data?.reply || '').trim();
      const jsonMatch = rawReply.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const validStages = ['New Lead', 'Contacted', 'Payment Sent', 'Won', 'Lost'];
        const detectedStatus = validStages.includes(parsed?.status) ? parsed.status : 'Contacted';
        const detectedScore = Math.min(100, Math.max(10, Number(parsed?.score) || 75));
        const label =
          detectedScore >= 85
            ? 'Hot Lead'
            : detectedScore >= 60
            ? 'Warm Lead'
            : 'Cold Lead';
        return {
          status: detectedStatus,
          sentiment: `${label} • Score ${detectedScore}/100`,
          score: detectedScore,
        };
      }
    } catch {
      // Fallback below
    }
  }

  if (
    lower.includes('price') ||
    lower.includes('fee') ||
    lower.includes('details') ||
    lower.includes('mahiti') ||
    lower.includes('माहिती') ||
    lower.includes('फी') ||
    lower.includes('किंमत')
  ) {
    return { status: 'Contacted', sentiment: 'Hot Lead • Score 85/100', score: 85 };
  }

  return { status: 'Contacted', sentiment: 'Warm Lead • Score 70/100', score: 70 };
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
          meta_phone_id: String(phoneNumberId || '').trim(),
        },
      ] as any);
    }
  }

  return true;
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
      const hasImageMedia = String(message?.type || '').toLowerCase() === 'image';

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

        if (phoneNumberId) {
          const isPlanExpired =
            client?.billing_cycle === 'expired' ||
            (client?.plan_expires_at && new Date(client.plan_expires_at).getTime() < Date.now());

          if (isPlanExpired) {
            return NextResponse.json({ success: true, expired: true }, { status: 200 });
          }

          let apiKey = String(client?.geminiApiKey || process.env.GEMINI_API_KEY || '').trim();
          if (!apiKey) {
            const { data: adminRow } = await supabase
              .from('client_settings')
              .select('geminiApiKey')
              .ilike('client_email', 'aidigitalskillsgrowth@gmail.com')
              .maybeSingle();
            apiKey = String(adminRow?.geminiApiKey || '').trim();
          }

          // AI Workflow नियम तपासणे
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
            const delayMins = Number(wf.followup_delay_minutes || 0);
            const wfFollowupMsg = String(wf.followup_message || wf.reply_template || '').trim();
            const wfPhone = String(senderPhone || '').replace(/\D/g, '').replace(/^91/, '').slice(-10);
            if (delayMins > 0 && wfFollowupMsg && wfPhone) {
              const { data: existingPending } = await supabase
                .from('scheduled_followups')
                .select('id')
                .eq('meta_phone_id', phoneNumberId)
                .eq('customer_phone', wfPhone)
                .eq('status', 'pending')
                .limit(1);
              if (!existingPending || existingPending.length === 0) {
                await supabase.from('scheduled_followups').insert([{
                  meta_phone_id: phoneNumberId,
                  customer_phone: wfPhone,
                  message: wfFollowupMsg,
                  campaign_type: 'workflow_followup',
                  status: 'pending',
                  send_at: new Date(Date.now() + delayMins * 60000).toISOString(),
                }]);
              }
            }
                break;
              }
            }
          }

          // AI Lead Scoring & Auto-Pipeline Movement (प्रत्येक इनकमिंग मेसेज/इमेजवर)
          try {
            const aiScoring = await analyzeLeadIntentAndStage(
              messageText,
              hasImageMedia,
              apiKey,
              request.nextUrl.origin
            );

            const cleanPhone = senderPhone.replace(/^91/, '');
            const { data: existingLead } = await supabase
              .from('leads')
              .select('id, status')
              .eq('meta_phone_id', phoneNumberId)
              .eq('phone', cleanPhone)
              .maybeSingle();

            if (existingLead?.id) {
              const nextStatus =
                existingLead.status === 'Won' ? 'Won' : aiScoring.status;
              await supabase
                .from('leads')
                .update({
                  status: nextStatus,
                  sentiment: aiScoring.sentiment,
                  notes: `AI Auto-Moved (${nextStatus}): "${messageText.slice(0, 120)}"`,
                })
                .eq('id', existingLead.id);
            } else {
              await supabase.from('leads').insert([
                {
                  client_email: client?.client_email || '',
                  meta_phone_id: phoneNumberId,
                  name: contactName || `WhatsApp Lead (${cleanPhone.slice(-4)})`,
                  phone: cleanPhone,
                  service: matchedWorkflow?.lead_service || 'WhatsApp Inquiry',
                  deal_value: Number(matchedWorkflow?.lead_value) || 2000,
                  status: aiScoring.status,
                  source: matchedWorkflow ? `Workflow: ${matchedWorkflow.name}` : 'WhatsApp AI Scoring',
                  sentiment: aiScoring.sentiment,
                  notes: `AI Auto-Scored (${aiScoring.score}/100): "${messageText.slice(0, 120)}"`,
                  pipeline_id: 'default_main',
                },
              ]);
            }
          } catch (scoreErr) {
            console.error('AI Lead Scoring non-blocking error:', scoreErr);
          }

          // टेक्स्ट मेसेज असल्यास Auto-Reply पाठवणे
          if (message.text?.body) {
            const allowedList = Array.isArray(client?.allowed_modules)
              ? client.allowed_modules
              : ['inbox', 'agents'];
            const hasModuleAccess =
              allowedList.includes('inbox') ||
              allowedList.includes('agents') ||
              allowedList.includes('workflow');

            const systemPrompt = String(client?.systemPrompt || '').trim();
            const autoReplyEnabled = client?.aiAutoReply !== false;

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
    }

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (err: any) {
    console.error('Webhook POST Catch Error:', err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}