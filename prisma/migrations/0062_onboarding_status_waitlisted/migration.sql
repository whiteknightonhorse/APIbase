-- T-1055 (ONBOARD-1207): the review script gains the decision "waitlist" -> status 'waitlisted'.
-- Widen the status check; existing rows are untouched.
ALTER TABLE "onboarding_submissions" DROP CONSTRAINT IF EXISTS "onboarding_submissions_status_check";
ALTER TABLE "onboarding_submissions" ADD CONSTRAINT "onboarding_submissions_status_check"
    CHECK ("status" IN ('pending', 'accepted', 'rejected', 'waitlisted'));
