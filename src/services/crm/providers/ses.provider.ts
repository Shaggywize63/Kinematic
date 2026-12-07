/**
 * AWS SES email provider. Uses @aws-sdk/client-sesv2's SendEmail with Simple
 * content (Subject/Body/Headers/Attachments all live on that one message —
 * no raw MIME construction needed, unlike SES v1's SendRawEmail). Configured
 * via env:
 *
 *   EMAIL_PROVIDER=ses
 *   AWS_SES_REGION=ap-south-1   (defaults to ap-south-1 — same region as the
 *                                 rest of the backend's AWS footprint)
 *
 * No access keys: the SDK's default credential chain picks up the ECS task
 * role (kinematic-ecs-task), which carries ses:SendEmail/SendRawEmail scoped
 * to the verified kinematicapp.com identity.
 *
 * A `path` attachment (e.g. a signed Supabase Storage URL for a generated
 * proposal PDF) is fetched here and sent as raw bytes — SES's Attachment
 * type takes bytes, not a URL it fetches itself (unlike Resend's `path`).
 */
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import type { EmailProvider, EmailSendInput, EmailSendResult } from './emailProvider.interface';
import { logger } from '../../../lib/logger';

const client = new SESv2Client({ region: process.env.AWS_SES_REGION || 'ap-south-1' });

async function attachmentBytes(a: { path?: string; content?: string }): Promise<Uint8Array> {
  if (a.content) return Buffer.from(a.content, 'base64');
  if (a.path) {
    const res = await fetch(a.path);
    if (!res.ok) throw new Error(`Failed to fetch attachment from ${a.path}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  throw new Error('Attachment has neither path nor content');
}

export const sesProvider: EmailProvider = {
  name: 'ses',
  async send(input: EmailSendInput): Promise<EmailSendResult> {
    const headers = input.headers && Object.keys(input.headers).length > 0
      ? Object.entries(input.headers).map(([Name, Value]) => ({ Name, Value }))
      : undefined;

    const attachments = input.attachments && input.attachments.length > 0
      ? await Promise.all(input.attachments.map(async (a) => ({
          FileName: a.filename,
          RawContent: await attachmentBytes(a),
          ContentType: a.content_type,
        })))
      : undefined;

    const command = new SendEmailCommand({
      FromEmailAddress: input.from,
      Destination: {
        ToAddresses: [input.to],
        CcAddresses: input.cc && input.cc.length > 0 ? input.cc : undefined,
        BccAddresses: input.bcc && input.bcc.length > 0 ? input.bcc : undefined,
      },
      Content: {
        Simple: {
          Subject: { Data: input.subject, Charset: 'UTF-8' },
          Body: {
            Html: { Data: input.html, Charset: 'UTF-8' },
            Text: input.text ? { Data: input.text, Charset: 'UTF-8' } : undefined,
          },
          Headers: headers,
          Attachments: attachments,
        },
      },
    });

    try {
      const res = await client.send(command);
      return { message_id: res.MessageId };
    } catch (e: unknown) {
      const msg = `ses send failed: ${e instanceof Error ? e.message : String(e)}`;
      logger.warn(`[ses] ${msg}`);
      throw new Error(msg);
    }
  },
};
