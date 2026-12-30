-- Reader feedback (#73, src/feedback.js). One row per message sent in the last
-- 24 hours, so a repeat can be refused and the daily cap counted. Holds a
-- SHA-256 fingerprint of the message, never its words or anything about the
-- reader. Rows are deleted after 24 hours.
CREATE TABLE feedback_recent (
  fingerprint TEXT PRIMARY KEY,
  sent_at     TEXT NOT NULL
);

CREATE INDEX idx_feedback_recent_sent_at ON feedback_recent(sent_at);
