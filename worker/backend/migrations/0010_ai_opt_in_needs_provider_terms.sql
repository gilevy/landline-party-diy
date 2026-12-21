-- AI on every phone. Until now a kit not marked adult was never treated as opted in, whatever
-- ai_opt_in held, because the Worker also checked the audience. That check is gone, so a row left at 1 on such a kit
-- would switch AI on at deploy without the user ever confirming their provider's terms. Clear those rows; the user
-- switches AI on from the phone card, with the provider-terms check box. Kits marked adult are untouched: one already
-- switched on stays on (keep it this way).

UPDATE kit SET ai_opt_in = 0 WHERE audience IS NULL OR audience <> 'adult';
