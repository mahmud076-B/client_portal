-- Soft remove: an admin can hide a campaign from the portal without losing its history.
-- Additive and backward compatible: nullable column, no default, nothing is rewritten.
-- Code that does not know the column keeps working. Safe to run more than once.
ALTER TABLE public.campaigns
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

COMMENT ON COLUMN public.campaigns.archived_at IS 'Set when an admin removes the campaign from the portal (soft remove). NULL = tracked. History is kept; restore clears it.';

-- Clients never see a removed campaign, whatever the app code does.
-- (Admins keep seeing it: the admin Meta page lists removed campaigns so they can restore them.)
DROP POLICY IF EXISTS "campaigns_select_own_client" ON public.campaigns;
CREATE POLICY "campaigns_select_own_client" ON public.campaigns
  FOR SELECT TO authenticated
  USING (archived_at IS NULL AND id IN (
    SELECT ca.campaign_id FROM public.campaign_assignments ca
    WHERE ca.client_id = (SELECT public.get_auth_client_id())
  ));
