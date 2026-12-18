import crypto from 'crypto';
import { supabaseAdmin } from '../lib/supabase';
import { currentProjectKey, getProjectConfig, projectHosts } from '../lib/projects';
import { logger } from '../lib/logger';

const SIGN_TTL_SEC = 5 * 60;

/**
 * The storage bucket of the project THIS request runs against.
 *
 * `supabaseAdmin` already resolves per request, so the object is written to the
 * right stack; reading the bucket from a bare env var meant the path we built
 * for it could belong to a different one.
 */
function bucketFor(): string {
  return getProjectConfig(currentProjectKey())?.storageBucket
    || process.env.DATA_API_STORAGE_BUCKET
    || 'distribution';
}

/**
 * The data-API origin of the project THIS request runs against, no trailing
 * slash.
 *
 * This used to be `process.env.DATA_API_URL` — the DEFAULT (Tata) stack —
 * whatever project the request was for. A Kinematic-tenant upload therefore
 * wrote the object to the Kinematic stack and handed back a URL on Tata's,
 * where it does not exist: every cheque, POD, return, offer and order-copy
 * photo that tenant took was a broken image.
 */
function dataApiOrigin(): string {
  const configured = getProjectConfig(currentProjectKey())?.url;
  return String(configured || process.env.DATA_API_URL || '').replace(/\/+$/, '');
}

/**
 * Distribution upload paths are deterministic and bucket-scoped:
 *   org/<org_id>/distribution/<kind>/<uuid>.<ext>
 *
 * Kinds: cheque | upi | pod | return | signature | kyc | scheme | order_copy
 *   - upi: the screenshot/photo of a UPI payment (collected at payment time).
 *   - scheme: the trade-offer artwork an admin uploads against a scheme.
 *   - order_copy: the photographed paper order slip a rep keys an order in from.
 */
export type UploadKind = 'cheque' | 'upi' | 'pod' | 'return' | 'signature' | 'kyc' | 'scheme' | 'order_copy';

export function buildUploadPath(orgId: string, kind: UploadKind, ext = 'jpg') {
  const id = crypto.randomUUID();
  const safeExt = ext.replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'jpg';
  return `org/${orgId}/distribution/${kind}/${id}.${safeExt}`;
}

/**
 * Issue a short-lived signed PUT URL for the FE / dashboard to upload an
 * asset. Returns the public path so callers can persist it on the entity
 * (cheque_image_url, pod_image_url, etc).
 */
export async function signUpload(orgId: string, kind: UploadKind, ext = 'jpg') {
  const bucket = bucketFor();
  const path = buildUploadPath(orgId, kind, ext);
  const { data, error } = await supabaseAdmin.storage
    .from(bucket)
    .createSignedUploadUrl(path);
  if (error) {
    logger.error(`[upload-signer] failed: ${error.message}`);
    throw new Error(error.message);
  }
  return {
    upload_url: data.signedUrl,
    token: data.token,
    bucket,
    path,
    public_url: `${dataApiOrigin()}/storage/v1/object/public/${bucket}/${path}`,
    expires_in: SIGN_TTL_SEC,
  };
}

/**
 * Validates that a stored URL came from our signed-upload flow. Defends
 * against attackers pasting arbitrary URLs into cheque_image_url,
 * pod_image_url, order_copy_url and the rest.
 *
 * The host is matched against EVERY name this project's stack answers on, not
 * one env var: the public hostnames were renamed in Dec 2026 and the old ones
 * still resolve, so a URL stored before the rename is ours and must keep
 * validating. `projectHosts` owns that list (see docs/SUPABASE_DEPENDENCY.md).
 *
 * The path check is unchanged in substance — same bucket, same
 * `org/<id>/distribution/<kind>/` prefix — but is made against the parsed
 * pathname so a crafted host cannot smuggle the prefix into a query string.
 */
export function isOurUploadUrl(url: string, orgId: string, kind?: UploadKind): boolean {
  if (!url || typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

  const key = currentProjectKey();
  const hosts = new Set(projectHosts(key));
  // The configured origin may not be in the registry at all under a test or a
  // single-project deployment, so keep it as a floor rather than a sole source.
  try {
    const configured = dataApiOrigin();
    if (configured) hosts.add(new URL(configured).host.toLowerCase());
  } catch { /* unparsable configured URL — the registry hosts stand alone */ }
  if (!hosts.has(parsed.host.toLowerCase())) return false;

  const prefix = `/storage/v1/object/public/${bucketFor()}/org/${orgId}/distribution/`;
  if (!parsed.pathname.startsWith(prefix)) return false;
  if (kind && !parsed.pathname.startsWith(prefix + kind + '/')) return false;
  return true;
}
