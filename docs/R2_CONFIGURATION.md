# Cloudflare R2 configuration — future operator procedure

**Phase 2D local S3-compatible testing is not production R2 verification.** These instructions configure the same adapter later; no R2 bucket, credential, deployment or public endpoint is provisioned by this document.

## 1. Create separate private buckets

In Cloudflare Dashboard → R2 object storage, enable R2 for the intended account and create dedicated staging/test and production buckets. Choose region/jurisdiction consistent with approved data residency. Keep the `r2.dev` public development URL disabled and do not attach a public custom domain. Presigned requests use the S3 API endpoint, not a public bucket URL.

Before applying lifecycle rules, approve the application's retention/accounting and in-flight-write safety policy. Do not enable automatic expiration merely by copying an example.

## 2. Create least-privilege application credentials

R2 Overview → Account Details → API Tokens → Manage → create an account-owned API token where possible. Select **Object Read & Write**, scope it to the specific bucket, and set expiry/rotation according to operations policy. Store the Access Key ID and the one-time Secret Access Key in the server secret manager. Never commit them, put them in client/Vite environment variables, paste them into reports, or expose them through browser storage.

Bucket creation/CORS administration needs a separate operator credential if required; the running application does not need global account administration. Prefer distinct credentials per environment.

Primary reference: [R2 authentication and bucket-scoped permissions](https://developers.cloudflare.com/r2/api/tokens/).

## 3. Configure the server adapter

Set server-side storage endpoint to `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, region `auto`, selected private bucket, access key ID and secret access key. Jurisdictional buckets use their matching endpoint (for example EU: `https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com`). Use the variable names and validated limits documented by the storage config and `.env.example`; fill secrets via the secret manager, not shell history.

Configure a short signed-URL expiry (development default 300 seconds), per-type byte limits, per-user quota, multipart threshold/part size and bounded concurrency. These do not set SaaS pricing. Keep the endpoint fixed in server configuration; never accept it from an upload request.

The adapter uses standard S3 operations including multipart, HEAD, bounded/streaming GET, CopyObject with a pinned source and DeleteObject where explicitly authorized. R2 differs from AWS in some features; do not assume ACL/versioning/checksum algorithms are interchangeable. The application does not depend on R2-specific beta destination-copy condition headers.

Primary references: [S3 API compatibility](https://developers.cloudflare.com/r2/api/s3/api/), [conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/).

## 4. Set restrictive bucket CORS

Bucket → Settings → CORS Policy → Add/Edit JSON. Replace the example origin with the **exact** approved application origin, without a trailing path:

```json
[
  {
    "AllowedOrigins": ["https://studio.example.com"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["Content-Type", "Content-MD5", "Range"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Range", "Accept-Ranges"],
    "MaxAgeSeconds": 300
  }
]
```

Do not use `*`, enable public access, or permit arbitrary customer origins to fix a failed upload. R2 may omit CORS headers for expired signatures, making the browser surface a network error rather than a readable 403 body; retry must request a fresh URL.

Primary references: [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/), [presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/).

## 5. Verify on a dedicated R2 test bucket before production

Run the committed storage/API/browser tests with a deliberately selected isolated test database and dedicated R2 test bucket. Do not use the local-only bucket setup script against production. Verify signed PUT checksum/content-length enforcement, multipart part sizes/list/complete/abort, ambiguous completion recovery, source-pinned copy, range 206 playback, signature expiry, exact-origin CORS denial, anonymous listing denial, owner isolation, atomic quota and reference-safe deletion.

Inspect object counts/bytes and local API memory during a real multipart upload. Confirm staging/quarantine retention overhead and safe operator reconciliation. Use only generated fixtures; clean only their dedicated test bucket/prefix. Record actual provider/account region and test outcomes without secrets. Only that executed evidence can establish real R2 verification.

Production activation, TLS/domain changes, retention automation and credential installation on production services need separate approval.
