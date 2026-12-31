export const removeTrackingRevisions = `
  DROP TRIGGER assign_tracking;
  DROP TRIGGER earlier_capture;
  ALTER TABLE entry_sources DROP COLUMN tracking_revision;
  ALTER TABLE schedule_versions DROP COLUMN tracking_revision;
  ALTER TABLE schedule_versions DROP COLUMN tracking_since;
`;
export const removeTrackingColumns =
  removeTrackingRevisions +
  `
  ALTER TABLE profile DROP COLUMN tracking_preference;
  ALTER TABLE profile DROP COLUMN cycle_hold;
  ALTER TABLE profile DROP COLUMN cycle_confirmed_at;
  ALTER TABLE daily_logs DROP COLUMN pregnancy_context;
`;
