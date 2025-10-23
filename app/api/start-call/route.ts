export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** ✅ Schema (unchanged) */
const requestSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  email: z.string().email('Invalid email address'),
  phone: z
    .string()
    .regex(/^\+[1-9]\d{1,14}$/, 'Phone must be in E.164 format (e.g., +14155551234)'),
  niche: z.enum(['property', 'edu_consultant']),
  voice: z.enum(['male', 'female']),
  consent: z.literal(true),
});

type RequestData = z.infer<typeof requestSchema>;

/** 🧠 Simple rate limiting */
const rateLimitMap = new Map<string, number>();
const phoneCallMap = new Map<string, number>();

function checkRateLimit(ip: string) {
  const now = Date.now();
  const last = rateLimitMap.get(ip);
  if (last && now - last < 60_000) return false;
  rateLimitMap.set(ip, now);
  return true;
}
function checkPhoneLimit(phone: string) {
  const now = Date.now();
  const last = phoneCallMap.get(phone);
  if (last && now - last < 3_600_000) return false;
  phoneCallMap.set(phone, now);
  return true;
}

/** 🎯 Agent ID lookup (unchanged) */
function getAgentId(niche: string, voice: string): string {
  const map: Record<string, string | undefined> = {
    'property_male': process.env.AGENT_ID_PROPERTY_M,
    'property_female': process.env.AGENT_ID_PROPERTY_F,
    'edu_consultant_male': process.env.AGENT_ID_EDUCONS_M,
    'edu_consultant_female': process.env.AGENT_ID_EDUCONS_F,
  };
  const id = map[`${niche}_${voice}`];
  if (!id) throw new Error(`Agent ID not configured for ${niche} - ${voice}`);
  return id;
}

/** ☎️ Submit batch call to ElevenLabs (puts variables in conversation_initiation_client_data) */
async function sendCallToElevenLabs(
  data: RequestData,
  agentId: string,
  companyName: string
) {
  const elevenNumberId = process.env.ELEVENLABS_PHONE_NUMBER_ID!;
  const apiKey = process.env.ELEVENLABS_API_KEY!;

  const payload = {
    agent_id: agentId,
    agent_phone_number_id: elevenNumberId,
    recipients: [
      {
        phone_number: data.phone,

        // ✅ THIS is where EL reads vars for batch calls
        conversation_initiation_client_data: {
          dynamic_variables: {
            user_name: data.name,                 // must match agent variable
            company_name: companyName || '',      // must match agent variable
            // you can add more here if you use them in the prompt
          },

          // (optional) per-call overrides, if you ever want them:
          // conversation_config_override: {
          //   agent: { first_message: `Hi ${data.name}, ...` },
          //   // tts, voice, etc. can also be overridden here
          // },
        },

        // (optional) your internal reference id:
        // id: `lead-${Date.now()}`
      },
    ],
    call_name: `Outbound ${new Date().toISOString()}`,
    scheduled_time_unix: Math.floor(Date.now() / 1000),
  };

  // 🔍 Debug exactly what we send
  console.log('--- BATCH CALL PAYLOAD (vars) ---');
  console.log(
    JSON.stringify(
      payload.recipients?.[0]?.conversation_initiation_client_data,
      null,
      2
    )
  );
  console.log('agent_id:', payload.agent_id);
  console.log('agent_phone_number_id:', payload.agent_phone_number_id);
  console.log('call_name:', payload.call_name);
  console.log('scheduled_time_unix:', payload.scheduled_time_unix);
  console.log('---------------------------------');

  const response = await fetch(
    'https://api.elevenlabs.io/v1/convai/batch-calling/submit',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'xi-api-key': apiKey },
      body: JSON.stringify(payload),
    }
  );

  const text = await response.text();
  if (!response.ok) {
    console.error('❌ ElevenLabs API error:', response.status, text);
    throw new Error(`ElevenLabs API failed: ${text}`);
  }

  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  console.log('✅ ElevenLabs API success:', parsed);
  return parsed;
}

/** 🚀 POST handler */
export async function POST(request: NextRequest) {
  try {
    const ip =
      request.headers.get('x-forwarded-for') ||
      request.headers.get('x-real-ip') ||
      'unknown';

    if (!checkRateLimit(ip)) {
      return NextResponse.json(
        { error: 'Rate limit exceeded. Try again in a minute.' },
        { status: 429 }
      );
    }

    // Get raw body so we can map voice and pull company
    const raw: any = await request.json();

    console.log('--- RAW BODY FROM CLIENT ---');
    console.log(raw);
    console.log('----------------------------');

    // Map UI voice ("eric" | "alexis") → schema voice ("male" | "female")
    if (typeof raw.voice === 'string') {
      if (raw.voice === 'eric') raw.voice = 'male';
      if (raw.voice === 'alexis') raw.voice = 'female';
    }

    // Validate against schema
    const validation = requestSchema.safeParse(raw);
    if (!validation.success) {
      console.error(
        'Validation error fields:',
        validation.error.flatten().fieldErrors
      );
      return NextResponse.json(
        { error: 'Validation failed', details: validation.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const data: RequestData = validation.data;

    // Company comes from the raw body (not in schema on purpose)
    const companyName: string =
      typeof raw.company === 'string' ? raw.company.trim() : '';

    console.log('--- VALIDATED INPUT ---');
    console.log({ ...data, company: companyName });
    console.log('-----------------------');

    if (!checkPhoneLimit(data.phone)) {
      return NextResponse.json(
        { error: 'Phone already called within 1 hour.' },
        { status: 429 }
      );
    }

    const agentId = getAgentId(data.niche, data.voice);

    const callResponse = await sendCallToElevenLabs(
      data,
      agentId,
      companyName
    );

    console.log('✅ ElevenLabs call triggered:', callResponse);
    return NextResponse.json({ success: true, call: callResponse });
  } catch (err: any) {
    console.error('❌ Error in start-call API:', err);
    return NextResponse.json(
      { error: err?.message || 'Unexpected error occurred.' },
      { status: 500 }
    );
  }
}
