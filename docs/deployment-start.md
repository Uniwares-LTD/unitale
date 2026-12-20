# Unitale deployment setup

Configure deploy/environments/staging.json and production.json with this project's public bindings. External targets are staging and prod; retained production paths and APP_ENV=production stay unchanged.

Run npm run deploy:ops -- doctor staging (or prod). Collect missing credential references through the secure channel. Run scripts/deploy/staging-setup.py with --environment staging or prod to preview the existing setup flow. Review its exact digest before applying. Never copy parent database, Firebase web registration, network allocations or credentials.

Before the first staging step, create a private object-store bucket and a credential scoped to it. A new project's staging and production profiles select `ASSET_STORE=s3` with `ASSET_S3_ENDPOINT`, `ASSET_S3_REGION` and `ASSET_S3_BUCKET` empty, so setup and release fail with `Missing public configuration: runtime.ASSET_S3_*` until they are filled. Keep the access key id and secret in the protected files `<project>/<environment>/<environment>-asset-s3-access-key-id.txt` and `<environment>-asset-s3-secret-access-key.txt` (see [object storage](deployment.md#object-storage-for-bytes-staging-and-production)). Bytes are never stored in MongoDB outside local work.

For Unitale's first staging installation, follow the ordered [first staging runbook](staging-first-deployment.md).

After reviewed host enrollment, promote main to _staging or _prod. A protected configuration change needs an immutable projected bundle and Infrastructure approval of the exact plan. Use deploy:ops plan, status, check, rollback, backup and restore. Backup and restore return approval plans; restore requires an exact snapshot and destination. Complete disposable recovery acceptance before production activation.

Review deploy/image-retention.proposal.json with Infrastructure after selecting the image repository. It grants no enrollment or cleanup authority. Install image-retention-v1, enroll this project explicitly, and inspect deploy:ops maintenance staging before release. Retention keeps at least three successful releases and fourteen days of activations, plus current/previous and pending recovery; image pulls require 20 GiB free.
