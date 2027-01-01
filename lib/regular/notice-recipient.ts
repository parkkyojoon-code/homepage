// The confirmed web quote belongs to this registration, not the student's
// profile. On-site confirmations retain old web quotes only for audit.
// Never substitute the payer's phone, including for pre-Alimtalk intakes.
export const noticePhoneSql = `(CASE
  WHEN r.notice_phone IS NOT NULL THEN r.notice_phone
  WHEN r.source='web' AND r.web_quote ? 'noticePhone' THEN r.web_quote->>'noticePhone'
  ELSE s.student_phone END)`
