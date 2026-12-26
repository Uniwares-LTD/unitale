# Repository preferences

## Work tracking

- Issue language: English

## Branches

- Integration branch: main
- Deployment branches: _staging (from main)
- Work branches: one per issue (for #64, `task/64-responsiveness`). Put every change for
  the issue on that branch, as successive PRs from it into main, and refresh it from main.
  Open a second branch for the same issue only for parallel implementation. Owner
  decision, 2026-12-15, after #64 had spread across eight short-lived branches.

Confirmed by the repository owner on 2026-11-15. Tracking uses the Uniwares
organization project #2; see [tracking.json](tracking.json).

The owner approved `_staging` on 2026-11-27 for the
[first staging deployment](../docs/staging-first-deployment.md) (#21). `_prod` is not
recorded; do not promote to it until the owner records it here. The release workflows and
[deployment guidance](../docs/deployment.md) came over from the Unibase template. The `upstream`
remote is Unibase and is used only for template updates: never push or open pull
requests there. Preserve existing work branches; see the [adapter](repository-adapter.md).

## Binary data

Owner decision, 2026-12-19: images and files are stored in object storage (`ASSET_STORE=s3`;
`ASSET_STORE=fs` for local work and tests), never as new bytes in MongoDB. Since the release of 2026-12-20 the app and the AI worker refuse (the payment worker too, since the import of Unibase `16161b0e`) the Mongo byte store outside `APP_ENV=local`, and the deployment tooling requires `ASSET_STORE=s3`. See
[ADR 0001](../docs/decisions/0001-binary-data-in-object-storage.md) and [deployment](../docs/deployment.md#object-storage-for-bytes-staging-and-production).

## Template imports

Import reviewed Unibase revisions on a clean branch from current `origin/main` and
merge the scoped adoption PR into Unitale `main` first. Then merge `main` normally
into active issue branches, including `feature/10-dify-workflow-design`. Preserve
existing feature history and keep its implementation out of the import PR.
A different route requires explicit user approval; the current checkout does not
select the import destination. See [the template procedure](../docs/template.md#receive-template-updates).
