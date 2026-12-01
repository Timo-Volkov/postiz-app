# Campaigns and events

Inspired by upstream gitroomhq/postiz-app#2376. Campaigns group root posts across channels, with metadata, links, reusable sequence steps and instructions for agents. Events are calendar records, not posts.

## Deployment and verification

- Back up PostgreSQL. Apply `var/docker/campaigns-events.sql` before upgrading an existing deployment if the deployment does not apply the Prisma schema automatically. Generate the Prisma client using the updated schema.
- Deploy Postiz before upgrading the permission wrapper. Enable campaign management only for selected keys.
- Run the CI build and tests and verify create/edit, cross-organization isolation, calendar filtering, multi-channel draft generation, no accidental publication, and permission enforcement on a staging installation.
- Campaign and event PUT requests replace the editable record; fetch and preserve fields before sending changes.
- Bulk operations use explicit root post IDs and expected publish dates, at most 100 per request. Published and recurring posts are not rescheduled. Whole-campaign shift moves eligible posts first, then campaign dates and upcoming events; this is not an atomic operation. If any step is uncertain, refresh before retrying.
- Sequence generation produces editable text placeholders, not AI-written copy. The campaign instructions are available to MCP agents for authoring. Dates are relative to the event instant in 24-hour UTC intervals; check local clock times across DST.
- Deletion of a campaign removes metadata and memberships, not posts. Events remain standalone. Deleting an event does not remove drafts.
- Analytics aggregate supported metrics per platform, up to 100 published posts, and report coverage rather than counting missing analytics as zero.

## Public API (/public/v1)

GET/POST /campaigns; GET/PUT/DELETE /campaigns/:id; PUT /campaign-memberships; GET/POST /events; PUT/DELETE /events/:id; GET/POST /events/:id/sequence; POST /campaigns/:id/bulk; GET /campaigns/:id/analytics?days=30.

Existing post creation accepts optional campaignId (null detaches when editing; absent preserves association). Calendar/list queries accept campaignId. The authenticated dashboard exposes analogous endpoints under /posts.
