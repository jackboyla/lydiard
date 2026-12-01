ALTER TABLE daily_checkins ADD COLUMN preceding_activity_id TEXT REFERENCES activities(id);
ALTER TABLE activity_feedback ADD COLUMN declared_workout_type TEXT CHECK (
  declared_workout_type IN ('easy_continuous','recovery_run','easy_with_strides','steady_continuous','threshold_intervals',
  'high_intensity_intervals','hill_sprints','hill_repetitions','race','time_trial','mixed')
);
