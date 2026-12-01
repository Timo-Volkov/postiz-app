-- Run before upgrading an existing deployment. No existing post rows are rewritten.
BEGIN;
CREATE TABLE IF NOT EXISTS "Campaign" (
  "id" TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL REFERENCES "Organization"("id"),
  "name" TEXT NOT NULL, "color" TEXT NOT NULL DEFAULT '#808080',
  "description" TEXT NOT NULL DEFAULT '', "instructions" TEXT NOT NULL DEFAULT '',
  "startAt" TIMESTAMP(3), "endAt" TIMESTAMP(3), "status" TEXT NOT NULL DEFAULT 'planned',
  "links" JSONB NOT NULL DEFAULT '[]', "sequence" JSONB NOT NULL DEFAULT '[]',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "Campaign_organizationId_idx" ON "Campaign"("organizationId");
CREATE TABLE IF NOT EXISTS "CampaignEvent" (
  "id" TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL REFERENCES "Organization"("id"),
  "campaignId" TEXT REFERENCES "Campaign"("id") ON DELETE SET NULL,
  "title" TEXT NOT NULL, "startAt" TIMESTAMP(3) NOT NULL, "endAt" TIMESTAMP(3),
  "location" TEXT NOT NULL DEFAULT '', "onlineUrl" TEXT, "registrationUrl" TEXT, "replayUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "CampaignEvent_organizationId_startAt_idx" ON "CampaignEvent"("organizationId", "startAt");
CREATE INDEX IF NOT EXISTS "CampaignEvent_campaignId_idx" ON "CampaignEvent"("campaignId");
CREATE TABLE IF NOT EXISTS "CampaignMembership" (
  "postId" TEXT PRIMARY KEY REFERENCES "Post"("id") ON DELETE CASCADE,
  "campaignId" TEXT NOT NULL REFERENCES "Campaign"("id") ON DELETE CASCADE,
  "sequenceKey" TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS "CampaignMembership_campaignId_idx" ON "CampaignMembership"("campaignId");
COMMIT;
