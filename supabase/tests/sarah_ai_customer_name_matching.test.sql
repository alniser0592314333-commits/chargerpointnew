-- Verify Arabic spelling normalization is candidate discovery only and never
-- silently treats a fuzzy name as an exact identity.
BEGIN;

DO $sarah_arabic_customer_match$
DECLARE
  v_query text;
  v_candidate text;
  v_score integer;
BEGIN
  v_query := public.sarah_ai_normalize_customer_lookup_text('إبراهيم الدعور');
  v_candidate := public.sarah_ai_normalize_customer_lookup_text('إبراهيم الضاعور');

  IF v_query <> 'ابراهيم دعور' OR v_candidate <> 'ابراهيم داعور' THEN
    RAISE EXCEPTION 'Arabic lookup normalization mismatch: %, %', v_query, v_candidate;
  END IF;

  IF public.sarah_ai_customer_name_edit_distance(v_query, v_candidate) <> 1 THEN
    RAISE EXCEPTION 'Expected one-character Arabic spelling distance';
  END IF;

  v_score := public.sarah_ai_customer_name_match_score('إبراهيم الدعور', 'إبراهيم الضاعور');
  IF v_score >= 1000 THEN
    RAISE EXCEPTION 'A plausible Arabic spelling variant was not returned as a candidate';
  END IF;

  IF public.sarah_ai_customer_name_match_score('إبراهيم الدعور', 'محمود شحادة') < 1000 THEN
    RAISE EXCEPTION 'Unrelated customer name was incorrectly treated as a candidate';
  END IF;

  IF public.sarah_ai_customer_name_match_score('أحمد أبو صفية', 'أحمد أبو صفية') <> 0 THEN
    RAISE EXCEPTION 'Exact customer names must rank ahead of fuzzy candidates';
  END IF;
END;
$sarah_arabic_customer_match$;

ROLLBACK;
