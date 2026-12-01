CREATE INDEX IF NOT EXISTS idx_activities_local_week ON activities(date(substr(coalesce(nullif(start_date_local,''),start_date),1,10),'-6 days','weekday 1'));
CREATE INDEX IF NOT EXISTS idx_activities_date_id ON activities(start_date,id);
CREATE INDEX IF NOT EXISTS idx_activities_local_start ON activities(coalesce(nullif(start_date_local,''),start_date));
CREATE INDEX IF NOT EXISTS idx_gym_local_start ON gym_sessions(coalesce(nullif(start_date_local,''),start_date));
