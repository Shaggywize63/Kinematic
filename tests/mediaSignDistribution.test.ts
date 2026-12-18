/**
 * Distribution photos live in a PRIVATE bucket and have to be signed.
 *
 * `upload-signer` has always handed back a `/storage/v1/object/public/
 * distribution/...` URL, but `distribution` is private on both stacks — that
 * URL answers 400 NoSuchBucket. Nothing rendered one until the offer artwork
 * and the order copy did, so the dead link went unnoticed. Making the bucket
 * public was not an option: cheques, signatures and KYC documents share it.
 *
 * So the bucket is signable here instead, which means two things are worth
 * pinning: that a distribution path is authorized on its OWN layout
 * (`org/<org_id>/distribution/<kind>/<uuid>`, which has no uploader segment),
 * and that the org prefix is still a wall — a signing endpoint that fell back
 * to "any path in a signable bucket" would be a cross-tenant read of every
 * cheque photo in the system.
 */
const createSignedUrl = jest.fn();
const adminClientFor = jest.fn(() => ({
  storage: { from: () => ({ createSignedUrl }) },
}));

jest.mock('../src/lib/projects', () => ({
  adminClientFor,
  knownProjectKeys: () => ['default', 'kinematic'],
  projectKeyForHost: () => 'kinematic',
  currentProjectKey: () => 'kinematic',
  getProjectConfig: () => undefined,
}));

import { signStoredUrlsForUser } from '../src/controllers/media.controller';

const ORG = '4e2b3517-c1ca-44d8-ac17-ebec68e1af1d';
const OTHER_ORG = '11111111-1111-4111-8111-111111111111';
const REP = '85f9fe8d-7fb3-497e-96cd-56c793c464d9';
const HOST = 'https://dataapi-kinematic.kinematicapp.com';
const OBJ = 'bf27ee3f-4c58-4534-a238-87ddcfc9ea1f.jpg';

const url = (org: string, kind: string) =>
  `${HOST}/storage/v1/object/public/distribution/org/${org}/distribution/${kind}/${OBJ}`;

const rep = { id: REP, org_id: ORG, role: 'user' } as never;
const admin = { id: 'a1', org_id: ORG, role: 'admin' } as never;

beforeEach(() => {
  createSignedUrl.mockReset();
  createSignedUrl.mockResolvedValue({ data: { signedUrl: `${HOST}/signed/${OBJ}` }, error: null });
});

describe('signing a distribution object', () => {
  it('signs offer artwork for a plain rep, who is the whole point of the screen', async () => {
    const [r] = await signStoredUrlsForUser(rep, [url(ORG, 'scheme')]);
    expect(r.signed).toBe(`${HOST}/signed/${OBJ}`);
    // The path the signer was handed is the object path, not the whole URL.
    expect(createSignedUrl).toHaveBeenCalledWith(
      `org/${ORG}/distribution/scheme/${OBJ}`, 300,
    );
  });

  it('signs an order copy for a rep as well, not just a manager', async () => {
    const [r] = await signStoredUrlsForUser(rep, [url(ORG, 'order_copy')]);
    expect(r.signed).not.toBeNull();
  });

  it('refuses another org\'s object, whatever the caller\'s role', async () => {
    for (const who of [rep, admin]) {
      const [r] = await signStoredUrlsForUser(who, [url(OTHER_ORG, 'cheque')]);
      expect(r.signed).toBeNull();
    }
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it('refuses a path that is in the bucket but not under any org prefix', async () => {
    const [r] = await signStoredUrlsForUser(admin, [
      `${HOST}/storage/v1/object/public/distribution/${OBJ}`,
    ]);
    expect(r.signed).toBeNull();
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it('refuses a path that only starts with the org id by coincidence', async () => {
    // `org/<org>/…` is required in full — `org/<org>-evil/…` must not pass.
    const [r] = await signStoredUrlsForUser(admin, [
      `${HOST}/storage/v1/object/public/distribution/org/${ORG}-evil/distribution/cheque/${OBJ}`,
    ]);
    expect(r.signed).toBeNull();
  });

  it('refuses traversal out of the org prefix', async () => {
    const [r] = await signStoredUrlsForUser(admin, [
      `${HOST}/storage/v1/object/public/distribution/org/${ORG}/distribution/../../${OTHER_ORG}/x.jpg`,
    ]);
    expect(r.signed).toBeNull();
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it('still refuses a bucket nobody made signable', async () => {
    const [r] = await signStoredUrlsForUser(admin, [
      `${HOST}/storage/v1/object/public/proposals/${ORG}/x.pdf`,
    ]);
    expect(r.signed).toBeNull();
  });

  it('degrades to null rather than throwing when no stack holds the object', async () => {
    createSignedUrl.mockResolvedValue({ data: null, error: { message: 'NoSuchKey' } });
    const [r] = await signStoredUrlsForUser(rep, [url(ORG, 'scheme')]);
    expect(r.signed).toBeNull();
  });
});

describe('the other buckets are unchanged', () => {
  it('still limits a non-manager to their own uploads', async () => {
    const mine = `${HOST}/storage/v1/object/public/kinematic-selfies/${ORG}/${REP}/${OBJ}`;
    const theirs = `${HOST}/storage/v1/object/public/kinematic-selfies/${ORG}/someone-else/${OBJ}`;
    expect((await signStoredUrlsForUser(rep, [mine]))[0].signed).not.toBeNull();
    expect((await signStoredUrlsForUser(rep, [theirs]))[0].signed).toBeNull();
  });
});
