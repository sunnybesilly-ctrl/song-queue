# Photo Wall archive and retention

Retention starts with the first upload signed by the updated Photo Wall upload function. The function adds the `party_media_retention_v1` tag to new authenticated uploads. Every 15 minutes the worker scans this tag and writes to `photo_retention_new_jobs`. This also covers uploads that never reached the live queue or were later removed from it. Existing Cloudinary assets, archive masters, and legacy job records are outside this workflow.

The worker downloads the original Cloudinary upload and writes it to the private Drive master folder. Firestore stores a server-only job per Cloudinary asset and version. Before accepting a copy, the worker checks its parent folder, size, SHA-256, asset and version metadata, trash state, and sharing permissions. A failed request is retried. Drive file IDs are reserved before upload so a retry after an ambiguous response reuses the same file. The worker never deletes Drive masters.

After four days, cleanup rechecks the Cloudinary asset and its bytes, rechecks the private Drive copy, and requests Cloudinary origin deletion by asset ID. The four days start at the later of the Cloudinary creation time and the current version time. The Admin API does not request CDN invalidation. Cached copies follow Cloudinary’s expiration behavior. A failed backup or recheck keeps the source in Cloudinary.

## Deploy and validate

1. Deploy the new-upload version of `createPhotoWallUpload` and `retainPhotoWallMedia` to `dj-photo-wall` with deletion disabled. Resume the Cloud Scheduler job after the new worker is active. Verify a private test upload, then deploy the Firestore rules and publish the Photo Wall pages.
2. Set `PHOTO_DRIVE_ARCHIVE_FOLDER` to the private archive folder ID in the Functions environment. Grant the Functions runtime identity `Secret Manager Secret Accessor` on each of the three specific secrets. Use the existing Secret Manager versions for `cloudinary-api-key`, `cloudinary-api-secret`, and `google-drive-token`. The Drive secret must contain an OAuth refresh credential with `refresh_token`, `client_id`, and `client_secret`. A scoped credential needs write access to the existing archive folder. If a `drive.file` credential cannot see the folder, explicitly authorize that folder for the same OAuth app, then add an updated version securely in Secret Manager.
3. Run `firebase-schedule-retainPhotoWallMedia-us-central1` from Cloud Scheduler. Check logs and `photo_retention_new_jobs` for a `verified` record. Confirm its matching original opens from the configured Drive folder and has no public sharing. Test a photo and a video on the projector and with a fresh guest code.
4. Set `PHOTO_RETENTION_DELETE_ENABLED=true` in the Functions environment and redeploy only `retainPhotoWallMedia` after successful live backup verification. Eligible jobs are revisited automatically. Remove the setting and redeploy the worker to suspend cleanup while backups continue.

New uploads use Cloudinary authenticated delivery. The guest gallery issues time-limited preview and download links that expire at the guest pass deadline. When an event closes, the gallery closes and the server stops issuing links. Previously issued links reach their original expiry. Pre-existing public uploads are excluded from the new guest gallery and keep their existing Cloudinary delivery. Admin and projector sessions can still view them. The public reaction screen shows the uploader's name without a private media thumbnail.

A Drive master contains the original **uploaded to Cloudinary**. The guest upload page can crop and resize photos before that upload. Media without the new retention tag, and files larger than 100 MiB, require separate archive handling. Oversize tagged jobs log a failure and keep their Cloudinary source.

## December 2026 repair

The Cloudinary lookup now sends the asset ID as the array parameter used by Cloudinary's SDK. An unexpected lookup response fails closed. After a delete request, the worker checks the same asset ID again before marking the job deleted. When Cloudinary still returns the asset or that check fails, the scheduled worker retries using the existing job and rechecks the Drive copy before any new deletion request.

Both site repositories use Pages deployments. The 15-minute job is defined by Firebase Functions and runs through Cloud Scheduler, independent of the projector and personal devices. Check the deployed revision and schedule state in the `dj-photo-wall` project. For rollout, keep deletion disabled until a live photo and video each have a verified private Drive master. Check the actual folder, permissions, and checksum evidence before enabling deletion. The configured archive holds the uploaded bytes, which may differ from the guest's camera original.

The repair continues to use the existing Secret Manager integration. The eligibility rule remains restricted to authenticated Photo Wall uploads with the dedicated retention tag and signed-upload ID format. Historical uploads require a separate inventory and a verified master for each asset before any cleanup. The broad `party_media` tag alone is insufficient proof of eligibility.

Record Cloudinary's storage, bandwidth, and transformation metrics separately during live validation. Storage is a current snapshot. Bandwidth and transformations are rolling 30-day metrics on the Free plan. Reverting this change uses the existing Git history. Disable the delete switch before a deployment rollback if cleanup needs to pause.

Production logs later showed repeated HTTP 400 responses from Cloudinary's signed Upload API destroy call. The worker now uses the Cloudinary Admin API to delete exactly one immutable asset ID with the existing server-only credentials. It still rechecks the exact private Drive master and exact source bytes before calling deletion, then queries Cloudinary again before recording completion. It makes no prefix or tag-wide deletion calls.

Cloudinary can return HTTP 400 for an absent immutable asset ID. The worker accepts that case only after the authenticated image or video lookup for the exact expected public ID confirms absence. Other errors leave the job retryable.
